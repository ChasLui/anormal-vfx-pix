# 更新与 Bug 修复日志 (Changelog)

按时间倒序记录 **Anormal VFX Pix** 的核心缺陷修复、跨平台兼容加固与功能迭代。

---

## [v1.1.0] - 2026-12-06

### 纯浏览器独立版 VFX Studio（双模式）、浏览器安全 ZIP / MC 3D 直出与 CodeQL 安全加固
- **新增（双模式浏览器独立后端）**：重构 `vfx-studio/app/project-fs.js` 为自动探测双模式架构（本地 Node 服务 vs 浏览器独立版，零 `/api/*` 404）；新增 `vfx-studio/app/browser-fs.js`（IndexedDB `anormal-vfx-studio-v1` 持久化 + 内存/localStorage 回退、首启 6 套精选示例预置、26 套内置模板加载、严格 Schema 与路径穿越校验、工作区 `.zip` 备份/重置与外部 `.vfx.json` 导入）与 `vfx-studio/app/browser-ai.js`（零 API Key 确定性离线智能合成引擎 + BYOK OpenAI / Anthropic 声明式直连，零 `eval`/`new Function`）。
- **新增（零依赖浏览器安全 ZIP 与 MC 3D 资源包直出）**：新增 `vfx-studio/sdk/export/zip.js`（`encodeZip` / `decodeZipEntries`，STORE 模式、UTF-8 编码、WASM SIMD128 CRC32 加速与路径穿越防卫，并由 `sdk/export/index.js` 统一导出）与 `vfx-studio/sdk/mc3d/pack-builder.js`（`buildMc3dPackFiles` / `exportMc3dPackZip`，100% 浏览器安全，纯前端同步生成并校验完整 Bedrock RP + BP 与 `.zip` 下载）。
- **升级（GitHub Pages `/studio/` 部署与 Studio 前端打磨）**：`scripts/build-pages.mjs` 将完整 `vfx-studio/app/`（→ `/studio/`）与 5 个浏览器安全 `sdk/mc3d/` 模块打包至 GitHub Pages 并纳入严格 CSP / 零 `node:*` / 无未保护 `Buffer` 门禁；VFX Studio 支持首屏直开实时示例、`?template=<id>` 深链、拖拽导入 `.vfx.json`、浏览器原生 WebM/MP4（`MediaRecorder` + WebAudio 混音，不支持时回退 APNG）与 MC 3D `.zip` 直出；演示站（`site/`）新增在线 Studio 主入口与模板一键跳转深链。
- **加固（CodeQL 全仓安全整改与新增测试套件）**：全面修复 5 类 CodeQL 高/中危安全告警——以 O(n) 字符循环消除 6 个模块多项式 ReDoS、白名单化 `sdk/audio/element_kits.js` 元素构造器派发、剥离 `server.mjs` / `ai/generator.mjs` HTTP 错误堆栈泄露、以 `O_NOFOLLOW` + `fstatSync` 原子化文件读写消除多处 TOCTOU 竞态、替换不安全临时路径并加固 `app/bake-worker.js` 消息来源校验；新增 `vfx-studio/browser-studio.test.mjs` 单元测试套件并接入 `npm test`（总计 **141 项测试** 全部通过）。

### 工程文档、五大子 Skill（V9）、包导出与自动化质量门禁补齐
- **修复**：修正 `README.md` 与 `SKILL.md` 中 `vfx.mjs inspect` 误写的 `--audio` 标志（音频遥测默认开启，正确标志为 `[--no-audio] [--per-frame]`）；修正 `AGENTS.md` 与 `SKILL.md` 中的无效裸模块说明符 `"vfx-studio/agent/api.mjs"` 为 `"./vfx-studio/agent/api.mjs"`。
- **新增（包导出映射）**：在根目录 `package.json` 增补 `"exports"`（`"."`、`./agent`、`./sdk`、`./sdk/export`、`./sdk/*`、`./package.json`），支持包名子路径直接导入且零外部依赖。
- **升级（五大子 Skill 全面对齐 V9）**：同步升级 `texture-design`、`element-design`、`body-design`、`trait-design`、`audio-design` 至 V9 规范，补全 7 种音频材质、11 种元素、13 种特性、9 种笔触、14 种主体（含 `flagships.js` / `extra.js`）、`IndexSurface.applySymmetry()`、管线倍增器、`palette-derive`、WASM SIMD128 音频一致性与 `validate --all` / `inspect` 验收门禁，并消除 `element-design` 示例 `id: "wind"` 冲突与多处标题计数偏差；补齐 `vfx-studio/agent/README.md` 的 `remixFile` / `derivePalette` / `vfx_batch` 取消支持与导出符号文档。
- **加固（自动化质量门禁与 CI）**：扩展 `scripts/check-repo.mjs` 新增浏览器安全边界（零 `node:*` 导入与未保护 `Buffer` 引用）、Schema ↔ `categories.js` 枚举与 `customPalettes` 一致性、Markdown 相对链接及 `// @section` 锚点覆盖率门禁；`scripts/build-pages.mjs` 纳入 `stage` 目录并将内置模板下限校验从 `14` 提升至 `26`；`.githooks/pre-commit` 统一委托 `scripts/check-repo.mjs`；`.github/workflows/ci.yml` 新增 `VFX_NO_WASM=1 VFX_WORKERS=0 npm test` 纯 JS 单线程回退测试与 YAML 校验步骤。

### 四层资产扩容、核心管线倍增器、多格式导出 SDK、质量遥测、变体矩阵与 Studio / 演练台全面升级
- **新增（四层白模资产库与 26 套模板）**：内置资产扩容至 **23 套 7 阶色板**（新增 5 套元素色板 + 5 套高表现设计师色板 + `sdk/core/palette-derive.js` 程序化色板派生与 6 预设）、**11 种元素粒子**（新增 `wind / water / earth / blood / arcane` 及完整 DSP 三件套）、**13 种动态修饰**（新增 `chromatic_split / speed_lines / gravity_pull / pixel_dither / heat_shimmer / runic_orbit` 及 DSP 声纹）、**9 种预设笔触**（新增 `wind_vortex / water_wave / thorn_vine / rune_ribbon`）、**14 种白模主体**（新增 `meteor_strike / ice_shatter / magic_circle / tornado_vortex / holy_pillar`）及 **26 套内置模板**（22 套 2D 像素 + 4 套 MC 3D）。
- **新增（核心管线倍增器与遥测/变体内核）**：`sdk/core/pipeline.js` 与 `vfx-file/1` 编译器新增图层级 **空间对称**（`mirrorX / mirrorY / radialSymmetry`）、**5 种融合模式与不透明度**（`over / max / add / subtract / mask` + `opacity`）、**时间重映射与双相无缝循环**（`timeOffset / timeScale / seamlessLoop`）及 **色板派生**（`palette.data.derive` / `layer.paletteTransform`）；新增确定性视觉+音频质量遥测器 `sdk/core/inspector.js`（`inspectVfxRender`，S..D 评级、白模 0..6 分布、循环连续度与告警码）与程序化变体引擎 `sdk/core/remix.js`（`remixVfxFile`）。
- **新增（零依赖浏览器安全多格式导出 SDK）**：新增 `vfx-studio/sdk/export/`（零 `node:*` 导入，浏览器与 Node 通用），内置无损 **GIF89a** 编码、全透明 **APNG/PNG** 编码、透明裁切雪碧图打包器（`packSpriteSheet`）与 **Aseprite JSON / Godot 4 `.tres` / Phaser 3 Atlas / Unity Atlas / CSS `@keyframes`** 五大引擎清单直出。
- **新增（CLI & Agent 16 工具）**：MCP 扩展至 **16 个工具**（新增 `vfx_inspect` / `vfx_remix` / `vfx_batch` / `vfx_derive_palette`）；CLI 新增 `inspect` / `remix` / `batch` / `palette derive|list` 与 `render --gif --apng --atlas --trim`。
- **升级（VFX Studio 与 GitHub Pages 演示站）**：
  - VFX Studio 舞台新增纯瞬态 **洋葱皮 (`O`)**、**0.25×–2× 变速播放（联动 WebAudio）**、**Ping-Pong 往返**、**逐帧步进 (`←`/`→`/`Space`)**、**实时像素质量与白模 0..6 遥测 HUD**（`#sp-hud-telemetry`）及 **一键浏览器直出多格式菜单**（`#sp-btn-export-more`）；
  - 新增顶栏 **「变体矩阵」** 弹窗（`vfx-studio/app/remix-modal.js`，6 组峰值帧极速预览 + 质量分，支持保留 50 步撤销的应用与另存为新特效），并在图层/色板节点新增默认收起的 `.gn-adv` 高级管线与程序化派生折叠面板；
  - GitHub Pages 演示站（`site/`）全面改为动态资产计数，新增 **GIF / APNG / Godot `.tres` / Aseprite JSON** 浏览器直出按钮、实时 **质量遥测徽章** 与 **色相派生 / 随机变体 (Remix)** 快捷条，保持 Safari 响应式布局与严格 CSP。

### 合入 PR #9（GitHub Pages Safari 响应式布局修复 · `525c24a` / `0e258a2`）
- **修复**：调整 `site/site.css` 基准测试统计卡片（`.bench-stats`）列宽比例与窄屏断点（`<= 1140px` 切换三列布局），避免 Safari 下统计文本截断；为 `.hero` 与 `.section` 补充 `scroll-margin-top: 76px`，修复吸顶导航跳转锚点时遮挡章节标题的问题。

### 合入 PR #8（WASM SIMD128 文档与 GitHub Pages 演练台升级 · `89a8252` / `5e1ff84`）
- **新增 / 更新**：升级 GitHub Pages 演示站（`site/index.html`、`site/site.css`、`site/site.js`、`scripts/build-pages.mjs`），新增浏览器端 15 套 2D 模板实时性能基准测试、WASM SIMD128 运行时状态徽章、旗舰 2D 与 MC 3D 展示画廊；同步更新 `README.md`、`AGENTS.md`、`CONTRIBUTING.md`、`SKILL.md`、`vfx-studio/agent/README.md` 与 `vfx-studio/docs/minecraft-bridge.md`。

### 合入 PR #7（便携 WebAssembly SIMD128 加速核与 Node.js 多核并行后端 · `4d28339` / `0534f49`）
- **新增（WASM SIMD128 便携加速核）**：在 `scripts/wasm-src/{noise_png,pixel,audio}.c` 实现像素渲染、无缝噪声/流场烘焙与 DSP 音频三大 C 核，经 `zig cc -target wasm32-freestanding -O3 -msimd128 -nostdlib` 编译为自包含纯 ESM 模块（`npm run wasm:build` 一键复现）：
  - `vfx-studio/sdk/core/wasm-pixel.js`（内嵌 ~80 KB WASM，`isWasmPixelReady()`）
  - `vfx-studio/sdk/core/wasm-noise.js`（内嵌 ~46.5 KB WASM，`getWasmNoisePng()`）
  - `vfx-studio/sdk/audio/wasm-audio.js`（内嵌 ~107 KB WASM，`HAS_WASM_AUDIO`）
  - 浏览器与 Node >= 20 同构（浏览器分发目录 `vfx-studio/sdk/{assets,audio,character,core,preview,schema,templates}` 保持零 `node:*` 导入），支持自动纯 JS 回退与 `VFX_NO_WASM=1` 开关。
- **新增（Node.js `worker_threads` 多核并行后端）**：新增 `vfx-studio/sdk/node/{worker-pool,render-worker,parallel}.mjs` 并在 `sdk/core/pipeline.js` 增加浏览器安全的可选并行钩子。采用持久化 `.unref()` Worker 池 + `SharedArrayBuffer` / `Atomics` 缓存行间隔独立门铃槽（`VFX_WORKERS=0|N`，默认 `min(7, cpus - 1)` worker + 主线程）。`parallel.mjs` 导出 `registerNodeParallelBackend`、`unregisterNodeParallelBackend`、`renderClipsParallel`、`renderPipelineBatchParallel`、`bakeClipsAudioParallel`、`renderPreviewsParallel`、`warmupWorkerPool`、`shutdownWorkerPool` 与 `getWorkerPoolInfo`。
- **加速（MC 3D 多模板导出）**：`vfx-studio/sdk/mc3d/exporter.js` 在批量导出多套模板时自动启用 Worker 池并行执行 CPU 预处理，同时在主线程保留安全文件落盘与符号链接校验。
- **加固**：完成三轮对抗审计修复（`2ca352a`、`66dda26`、`0534f49`），封堵像素/音频 WASM 边界越界、`_edY0/_edY1` 边界与 `needDist` 回写、缓冲区别名及 Worker 池异常回退边界，并在 `core.test.mjs` 补充回归测试。
- **实测基准（Apple M1 Max 8P+2E · Node v24.22.2，对比基线 `71b9955b`）**：热缓存噪声+流场 ~2,537×（65.96 ms → 0.026 ms）、冷烘焙 59.5×（66.84 ms → 1.12 ms）、15 模板 4× 联系表 15.0×（211.61 ms → 14.11 ms）、MC 3D 3 模板导出 11.6×（410.30 ms → 35.28 ms）、15 模板 DSP 音频 10.3×（147.66 ms → 14.38 ms）、端到端 15 模板像素管线 7.63×（338.21 ms → 44.33 ms），15 模板与 30 张预览 PNG 0 像素差异、噪声/流场 SHA-256 位级一致、音频最大 RMS 差异 `0.537%` / 最小包络余弦 `0.99928`。

### 合入 PR #6（UKL 启发式纯 ESM 单线程性能优化 · `5082250` / `cc073ae`）
- **优化**：面向 `vfx-studio/sdk/{core,assets,audio,mc3d,node}` 34 个核心模块实施 UKL 启发式单线程优化（`e6aeb80`），消除渲染与 DSP 热路径临时对象分配、复用帧级/轨道级 TypedArray 缓冲、内联像素与噪声采样热循环，并优化 PNG/WAV 编码与 MC 3D 网格构建及校验开销。
- **加固**：完成对抗审计修复（`9d12dac`、`cc073ae`），补齐自定义音频插入子带余量保护与 `masterLimitPass2` 非有限峰值防护，确保优化后像素与音频契约稳定一致。

---

## 2026-12-05

### 合入 PR #5 补丁（MC3D MCP 导出、handoff 进度直通与浏览器 SDK 编码器隔离 · `71b9955` / `98f8e35` / `5b123d5`）
- **新增**：在 Agent API 与 MCP server 补齐 `exportMc3dFile` 与第 12 个 MCP 工具 `vfx_export_mc3d`，并在 MCP `notifications/progress` 通道直通 `handoff` 阶段进度通知。
- **修复 / 隔离**：将 Node 侧媒体编码器迁入 `vfx-studio/sdk/node/media-encode.mjs`，严格隔离浏览器分发目录零 `node:*` 导入边界，并同步修复流式生成、前端 UI 细节与 CodeQL 静态分析告警。

### 20:20 — 合入 Upstream PR #2（Codex 自定义 Provider HTTP/SSE 兼容）并完成校验与重试边界加固
- **新增（Upstream PR #2 by [@ZYM-GAME](https://github.com/ZYM-GAME)）**：在「AI 配置 → 本机 CLI → Codex」中新增可选的 **Codex HTTP/SSE 自定义 provider**（`codexHttpProvider`）；当自定义 WebSocket provider 断流重连超时时，工作室仅在单次 `codex exec` 调用中注入 `-c model_providers.<id>.supports_websockets=false` 改走 HTTP/SSE，不改动用户本机 `~/.codex/config.toml`。同步在 Codex 超时检测到 `stream disconnected` / `sampling_error=request timed out` 时展示明确中文排查指引，并修正 `testAiConnection()` 中 Codex 回显模型为 `"default"`。
- **加固**：`vfx-studio/ai/generator.mjs` 为 `parseCodexHttpProvider()` 的非法 ID 校验错误补充 `status = 400` 与 `nonRetryable = true`；在 `saveAiConfig()` 中确保切换保存 `claude` / `OpenAI` / `Anthropic` 等非 Codex 通道时不被隐藏输入框的残留非法值拦截；对未配置 `codexHttpProvider` 且命中 Codex 流断连超时的请求标记 `nonRetryable = true`，避免外层重复 3 轮 150s 等待。
- **文档**：更新 `README.md` 最新更新说明、Codex 提示块与贡献者表（新增 **[@ZYM-GAME](https://github.com/ZYM-GAME)**）。

### GitHub 工程化、安全 CI/CD 与纯 ESM 在线演练台（GitHub Pages）
- **新增**：完善 Git 规范与 `.githooks`，搭建安全加固的 GitHub Actions 工作流（`ci.yml` 跨平台测试与契约校验、`codeql.yml` 静态安全分析、`pages.yml` 自动构建部署）。
- **新增**：纯浏览器 ESM 在线演练台与 SDK 完整音画验收台（`scripts/build-pages.mjs`），发布至 GitHub Pages（`https://chaslui.github.io/anormal-vfx-pix/`），并修复架构卡片代码标签、暗色滚动条与内联 SVG favicon 404 问题。
- **修复**：兼容 Windows 下 `SIGTERM` 终止预览子进程的退出信号断言。

### 引擎性能优化与全链路安全 / 渲染 / 前端 / Agent 工程加固
- **优化**：显著优化像素渲染管线、DSP 音频合成与 PNG/WAV 导出性能，减少热路径临时分配与重复计算。
- **修复**：修复渲染管线、纹理采样契约、音频边界、导出编码与契约校验缺陷；统一 `graph-state.js` 复用 `sdk/core/vfx-file.js` 单一图编译器，打通 Node 侧生成资产安全加载。
- **加固**：全面加固 Studio 服务端、AI 生成器、受限沙箱与代码索引器安全边界；加固 MCP 消息分帧、Agent API、Worker 隔离与 CLI 参数校验。
- **加固**：解耦预览器内联脚本以符合严格 CSP，系统性加固 Studio 前端与预览器 XSS 防护、Worker/Audio 生命周期清理、竞态条件与键盘可访问性。

---

## 2026-12-04

### 23:34 — 打破 AI 生成黑盒：可展开实时详情抽屉、手动切入出代码、思考草稿接续与 Claude 配置直连
- **新增**：`vfx-studio/app/ai-trace-panel.js` 并在右键文生弹窗（`gen-popover.js`）与多曲线画板弹窗（`sketch-shape-modal.js`）全量接入可展开「详情 ▾」实时抽屉，支持在生成中及结束后随时查看实时滚动的 **思考过程**、**生成代码**、**阶段日志（含耗时与重试原因）** 并一键复制，且展开时自动约束弹窗留在视口内。
- **新增**：思考阶段实时接管与断点续跑机制：
  - 后端 `/api/generate` 首帧下发 `meta.jobId`，新增 `POST /api/generate/handoff` 实时接管接口；思考进行中前端状态条出现「立即出代码」按钮，点击即可立刻保留已有思路并切入禁思考代码直出轮次，无需被动等待。
  - 无论手动取消、超时还是沙箱重试失败，前后端都会保留本次已捕获的思考方案（`resumeDraft`），状态条自动展示「基于已思考继续生成」按钮，且详情抽屉内的思考方案支持直接查看与微调后再跳过思考直出代码。
- **修复**：`vfx-studio/ai/generator.mjs` 将 `readClaudeDirectChannel()` 从仅限 DeepSeek 扩展至 `~/.claude/settings.json` 中配置的任意第三方 Anthropic 兼容端点（如 `https://api.minimax.cn/anthropic`，自动剥离 Claude Code 的 `[1M]`/`[200k]` 后缀并明确标注为 `模型名 (Claude配置直连)`），解决选用 `本机 CLI (claude)` 通道时绕过思考预算与接力保护导致 `150s` 硬超时强杀的问题；同时将原生 `claude CLI` 升级为 `--output-format stream-json --verbose --include-partial-messages` 实时流式解析（不兼容旧版自动回退 `text`）。
- **优化**：收紧慢推理模型的自动思考接力阈值（深度模式 `5500 字符 / 55s`，快速模式 `2400 字符 / 25s`），并修复 Node 24 下中止流读取时 `reader.cancel()` 返回已拒绝 Promise 的潜在未捕获异常。

### 22:42 — 修复 Anthropic 兼容通道无止境思考卡顿，新增「零浪费思考接力」与预算控制
- **修复**：`vfx-studio/ai/generator.mjs` 为 Anthropic 兼容通道补齐 `thinking` 思考预算控制：快速模式、连通性测试与思考接力轮次自动下发 `thinking: { type: "disabled" }`；深度模式针对推理模型下发 `thinking: { type: "enabled", budget_tokens: 2048 }`（自动满足 `max_tokens > budget_tokens` 并按 Anthropic 规范省略 `temperature`），遇到不兼容中转站返回 `HTTP 400` 时自动解析上下限或剔除 `thinking` 字段无缝重试。
- **修复**：扩展 `isReasoningModelName()`，将 `MiniMax-M2/M4`（`minimax-m\d`）与 `Kimi-K2` 纳入推理模型识别。
- **新增**：OpenAI 与 Anthropic 兼容通道全链路实装「零浪费思考接力（Thinking-to-Code Handoff）」与超时内容抢救机制：当模型纯思考超长（深度模式约 7000 字符 / 75s，快速模式约 3500 字符 / 35s）、思考耗尽 `max_tokens` 或流式超时断连时，不再直接取消并丢弃已等待的推理过程，而是保留已生成的思考笔记（`<finalized_design_notes>`）自动切入禁思考代码直出轮次（若已收到部分代码则自动断点续写），并在前端进度条实时提示「已保留思考方案，正在直接生成代码」。
- **修复**：`singleAnthropicTurn` 与 `singleOpenAiChatTurn` 不再在内层网络重试循环中对单轮总超时（`AbortError`）或流式空闲超时静默重复 3 次（此前会将单轮 240s 放大为 500s–720s 假死），同时将单轮默认上限收敛至 `150s`。

### 16:03 — 修复 Windows 端口 EACCES 启动失败、Claude CLI 证书警告刷屏与 AI 弹窗撑爆
- **修复**：`vfx-studio/server.mjs` 新增 `listenWithFallback()` 自动端口顺延机制；当默认端口 `4180` 遇到 Windows Hyper-V / WSL2 / Docker 排除端口段报错（`EACCES`）或端口占用（`EADDRINUSE`）时，不再直接崩溃，而是自动跨段切换至可用端口（`4181/4182 → 14180+ → 18080+ → 24180 → 随机空闲端口`）并打印实际访问地址。
- **增强**：`vfx-studio/sdk/cli/doctor.mjs`（通过 `npm run skill:sync` 同步至 Skill 副本）显式识别端口 `EACCES` 保留状态并给出 Windows 专项提示。
- **修复**：`vfx-studio/ai/generator.mjs` 新增 `formatCliFailureMessage()`，自动折叠去重 Claude Code CLI 因 `NODE_EXTRA_CA_CERTS` 输出的重复自签证书警告、保留真正导致退出的错误行并附带中文排查引导，同时对任意超长 `stderr` 进行头尾截断。
- **修复**：`vfx-studio/app/styles.css` 为 `.aic-dialog`（`max-height: min(88vh, 720px)`）、`.aic-body`、`.aic-probe-meta`（`max-height: 150px`）与 `.gp-status-text` 补齐最大高度与内部滚动限制，杜绝超长报错将弹窗顶部/底部操作栏顶出屏幕外。

### 15:18 — 新增旗舰 2D 与 MC 3D 展示动图、修复 3D 节点样式与缺失导入、标明贡献者
- **修复**：`vfx-studio/sdk/mc3d/mesh-builder.js` 补齐 `BEAM_DEFAULTS` 与 `EMITTER_DEFAULTS` 导入，修复打开含 `beam` / `emitter` 层的 3D 模板（如 `mc3d_hex_aegis_beam.vfx.json`）时报错的问题。
- **修复**：`vfx-studio/app/styles.css` 补齐 `.gnode-mc_shader`（`252px`）与 `.gnode-mc_postfx`（`238px`）节点卡片宽度定义，修复 MC 3D 节点标题中文竖排折行问题。
- **新增**：生成并收录 6 套全新展示动图与 1 张 3D 工作室全界面截图至 `docs/assets/`（旗舰 2D：`celestial_sword_array.gif` / `heavenly_thunder_dragon.gif` / `singularity_eclipse.gif`；MC 3D WebGL1 实时录制：`mc3d_molten_slash.gif` / `mc3d_ink_gold_crescent.gif` / `mc3d_hex_aegis_beam.gif` + `studio_mc3d_preview.png`）。
- **文档**：在 `README.md` 新增「最新更新说明 (What's New)」与「贡献者 (Contributors)」专栏，标明核心作者 **[@AlanUncommon](https://github.com/AlanUncommon)** 与 Upstream PR #1 贡献者 **[@Moki-fit](https://github.com/Moki-fit)**。

### 15:05 — 合入 Upstream PR #1（Minecraft 2D/3D 桥接管线）并完成体验与安全加固
- **新增（Upstream PR #1 by [@Moki-fit](https://github.com/Moki-fit)）**：集成我的世界（NetEase / 基岩版）2D 翻转书粒子导出（`vfx.mjs mc`）与 3D 参数化网格 + ES100/ES300 GLSL + 5-Pass 深度后处理 + Python 2.7 ModSDK 导出管线（`vfx.mjs mc3d` 与 Studio `3D MC` WebGL1 实时预览）。
- **修复**：将 VFX Studio 默认预览舞台恢复为 **2D 像素** 视图，仅在打开 `pipeline: "mc3d"` 模板或手动切换 `3D MC` 时惰性初始化 WebGL 渲染器并展示「导出 MC 3D (RP+BP)」按钮；若浏览器不支持 WebGL 则自动回退至 2D 像素预览并给出提示。
- **修复**：加固 `POST /api/export/mc3d`，统一使用跨平台 `isSubPath()` 校验导出路径边界，并动态加载用户自定义色板与 AI 生成资产，避免导出 AI 新主体时缺失资产。
- **清理**：脱敏 `vfx-studio/docs/minecraft-bridge.md`、`SKILL.md` 及相关注释中的私有本机磁盘路径与外部工程名称。
- **新增**：在 `README.md` 底部添加社区微信交流群二维码展示区。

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

---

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
