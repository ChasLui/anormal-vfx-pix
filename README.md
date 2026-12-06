# Anormal VFX Pix — 白模四层可组合像素特效引擎与 AI 锻造工作室

[![CI](https://github.com/ChasLui/anormal-vfx-pix/actions/workflows/ci.yml/badge.svg)](https://github.com/ChasLui/anormal-vfx-pix/actions/workflows/ci.yml)
[![Deploy GitHub Pages](https://github.com/ChasLui/anormal-vfx-pix/actions/workflows/pages.yml/badge.svg)](https://chaslui.github.io/anormal-vfx-pix/)
[![CodeQL](https://github.com/ChasLui/anormal-vfx-pix/actions/workflows/codeql.yml/badge.svg)](https://github.com/ChasLui/anormal-vfx-pix/actions/workflows/codeql.yml)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-339933)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

> **在线体验 (GitHub Pages)**：[在线 VFX Studio（零安装独立版）](https://chaslui.github.io/anormal-vfx-pix/studio/) · [交互演练台](https://chaslui.github.io/anormal-vfx-pix/) · [SDK 完整音画验收台](https://chaslui.github.io/anormal-vfx-pix/sdk/preview/viewer.html)（纯浏览器 ESM 实时渲染 + 2D/3D WebGL 舞台 + 44.1 kHz DSP 音效）

**零外部依赖、纯 ES Module** 的程序化像素游戏特效（Pixel VFX）与同步程序化音效（DSP SFX）创作系统。  
采用**「色板 → 元素粒子 → 动态修饰 → 形态对象」**正交四层白模架构，内置可视化节点编排器 **VFX Studio**、多曲线/可旋转椭圆分镜画板、AI 文生特效管道、Agent 工程入口（MCP / Code Mode / CLI）以及 **Minecraft（NetEase / 基岩版）2D/3D 导出与 WebGL1 实时预览管线**。

---

## 最新更新说明 (What's New)

- **纯浏览器独立版 VFX Studio（双模式架构）、浏览器直出 MC 3D ZIP 与 CodeQL 安全加固**：
  - **完整 VFX Studio 零安装上线 GitHub Pages**（[在线 VFX Studio](https://chaslui.github.io/anormal-vfx-pix/studio/)）：`vfx-studio/app/project-fs.js` 升级为 **自动探测双模式架构**（`浏览器独立版` vs `本地服务`），在静态托管下零 `/api/*` 404 静默切换至 `BrowserProjectFS`（`app/browser-fs.js`，IndexedDB 持久化 + 内存/localStorage 回退），首屏自动预置 6 套精选示例并直开实时舞台；支持 `?template=<id>` 深链、拖拽 `.vfx.json` 导入、工作区 `.zip` 一键备份与重置默认示例。
  - **零依赖浏览器安全 ZIP 与 MC 3D 打包器**：新增纯 ESM 浏览器安全 **ZIP 归档与校验模块**（`vfx-studio/sdk/export/zip.js`，STORE 模式、UTF-8 文件名、WASM SIMD128 CRC32 加速与路径穿越防卫）及 **浏览器安全 MC 3D 资源包构建器**（`vfx-studio/sdk/mc3d/pack-builder.js`，同步在内存中生成完整 RP + BP、ES100/ES300 GLSL、5-Pass 后处理、噪声/流场/帧条带 PNG、WAV 音频与 Python 2.7 ModSDK 脚本并通过内存静态校验，一键直出 `.zip`）。
  - **纯浏览器视频导出与离线/BYOK 声明式 AI**：浏览器独立版支持基于 `MediaRecorder` + WebAudio 混音的 **原生 WebM/MP4 视频直出**（不支持时自动回退无损 APNG）、**GIF / APNG / 五大引擎 Atlas** 直出，以及 `vfx-studio/app/browser-ai.js` 提供的零 API Key **离线智能合成引擎** 与 **BYOK OpenAI / Anthropic 直连**（仅输出安全声明式 JSON，零 `eval`/`new Function`）。
  - **CodeQL 安全加固与浏览器后端单元测试**：全仓消除多项式 ReDoS、白名单化音频元素动态派发、剥离 HTTP 响应堆栈泄露、原子化 `O_NOFOLLOW` 文件打开消除 TOCTOU 竞态、加固 `bake-worker.js` 来源校验与安全临时目录，并新增 `vfx-studio/browser-studio.test.mjs` 单元测试套件（`npm test` 增至 **141 项测试** 全部通过）。
- **四层白模资产扩军、管线倍增器、多引擎导出 SDK、质量遥测与变体矩阵**：
  - **内置资产与模板全面扩容**：内置 **23 套 7 阶色板**（含程序化色相/饱和度/色温/对比度/反相派生引擎 `sdk/core/palette-derive.js`）、**11 种元素粒子**（新增风 / 水 / 土 / 血 / 奥术及完整三件套 DSP 声纹）、**13 种动态修饰**（新增色差分离 / 速度线 / 引力拉扯 / 像素抖动 / 热浪折射 / 符文环与 DSP 声纹）、**9 种预设笔触**（新增疾风漩涡 / 水波浪纹 / 荆棘藤蔓 / 符文光带）、**14 种白模爆发主体**（新增陨星坠击 / 寒冰碎裂 / 魔法阵 / 龙卷漩涡 / 圣光柱）与 **2,600 套内置模板**（2,200 套 2D 像素 + 400 套 MC 3D，含 26 套核心磁盘模板与统一浏览器安全目录引擎 `sdk/templates/index.js`）。
  - **核心管线组合倍增器（`sdk/core/pipeline.js` & `vfx-file/1`）**：图层原生支持 **空间对称**（`mirrorX` / `mirrorY` / `radialSymmetry 2..16`）、**5 种融合模式与透明度**（`over / max / add / subtract / mask` + `opacity`）、**时间重映射与无缝双相循环**（`timeOffset` / `timeScale` / `seamlessLoop`）以及 **节点级色板派生**（`palette.data.derive` / `layer.paletteTransform`）。
  - **零依赖浏览器安全多格式导出 SDK（`vfx-studio/sdk/export/`）**：新增纯 ESM 浏览器+Node 通用导出模块，内置无损 **GIF89a** 动图编码、全透明 **APNG** 动图编码、透明裁切雪碧图打包器（`packSpriteSheet`）及 **Aseprite JSON / Godot 4 `.tres` / Phaser 3 Atlas / Unity Atlas / CSS `@keyframes`** 五大引擎清单直出。
  - **质量遥测与确定性变体引擎（`sdk/core/{inspector,remix}.js`）**：新增 `inspectVfxRender`（综合 S..D 评级、覆盖率、峰值帧、白模 `0..6` 分布、循环接缝连续度、音画同步与告警诊断码）与 `remixVfxFile`（基于 `mulberry32` 的确定性批量程序化变体生成）。
  - **Agent / CLI / Studio / 演练台全栈联动**：MCP 扩展至 **16 个工具**（新增 `vfx_inspect` / `vfx_remix` / `vfx_batch` / `vfx_derive_palette`）；CLI 新增 `inspect` / `remix` / `batch` / `palette derive|list` 与 `render --gif --apng --atlas --trim`；VFX Studio 舞台新增 **洋葱皮 (`O`)**、**0.25×–2× 变速播放（联动 WebAudio）**、**Ping-Pong 往返**、**逐帧步进**、**实时质量与白模 0..6 遥测 HUD**、**多格式浏览器直出菜单**、顶栏 **「变体矩阵」弹窗** 与节点折叠高级参数抽屉；GitHub Pages 演练台同步上线动态资产统计、GIF/APNG/Godot/Aseprite 直出、实时质量徽章与色相/Remix 快捷条。
- **便携 WebAssembly SIMD128 加速核与 Node.js 多核并行后端（PR #7）**：
  - 零外部依赖内置三大自包含 **WASM SIMD128** 加速模块（`sdk/core/wasm-pixel.js` ~80 KB、`sdk/core/wasm-noise.js` ~46.5 KB、`sdk/audio/wasm-audio.js` ~107 KB），由 `scripts/wasm-src/{pixel,noise_png,audio}.c` 经 `zig cc -target wasm32-freestanding -O3 -msimd128 -nostdlib` 编译生成（`npm run wasm:build` 一键复现）；浏览器与 Node >= 20 通用（浏览器分发目录零 `node:*` 导入），支持自动纯 JS 回退与 `VFX_NO_WASM=1` 开关。
  - 新增 Node.js 持久化 `.unref()` `worker_threads` 多核并行后端（`vfx-studio/sdk/node/parallel.mjs`），采用 `SharedArrayBuffer` + `Atomics` 缓存行间隔门铃槽（`VFX_WORKERS=0|N`，默认 `min(7, cpus - 1)` worker + 主线程），并提供 `registerNodeParallelBackend` / `renderPipelineBatchParallel` / `renderPreviewsParallel` / `bakeClipsAudioParallel` 等批量接口；MC 3D 多模板导出（`sdk/mc3d/exporter.js`）同步接入多核并行 CPU 预处理（主线程保留安全落盘与符号链接校验）。
  - Apple M1 Max / Node v24 实测（对比基线 `71b9955b`）：256×256 噪声+流场热缓存 **~2,537×** / 冷烘焙 **59.5×**、15 模板 4× 联系表 **15.0×**、MC 3D 3 模板含落盘与校验导出 **11.6×**、15 模板 DSP 音频 **10.3×**、15 模板端到端像素管线 **7.63×**（15 模板与 30 张预览 PNG 0 像素差异）。
- **UKL 启发式纯 ESM 单线程全链路性能优化（PR #6）**：
  - 面向 `sdk/{core,assets,audio,mc3d,node}` 34 个核心模块实施零分配热路径重写、帧级缓冲复用、预计算查表与采样器内联，显著降低单线程像素渲染、DSP 音频烘焙与 PNG/WAV 编码开销，并完成音频子带边界与非有限峰值安全加固。
- **Codex 自定义 Provider HTTP/SSE 流式兼容（Upstream PR #2 · Contributed by [@ZYM-GAME](https://github.com/ZYM-GAME)）**：
  - 在「AI 配置 → 本机 CLI → Codex」中新增可选的 **Codex HTTP/SSE 自定义 provider** 配置项，调用 `codex exec` 时以单次 `-c model_providers.<id>.supports_websockets=false` 覆写为 HTTP/SSE（不修改本机 `~/.codex/config.toml`），解决自定义 WebSocket provider 断流重连导致连通测试或生成超时的问题，并在日志命中流断开时给出针对性排查指引。
- **打破 AI 生成黑盒（实时详情抽屉、手动出代码、思考草稿接续）**：
  - 文生特效弹窗与多曲线画板支持随时展开 **「详情 ▾」** 实时查看思考过程、生成代码与阶段日志；思考阶段可随时点击 **「立即出代码」** 跳过剩余思考直出代码；中断或失败后自动保留可微调的思考方案并支持 **「基于已思考继续生成」**；自动识别 `~/.claude/settings.json` 中的第三方 Anthropic 兼容端点走流式直连。
- **Minecraft 2D/3D 桥接与 5-Pass 深度后处理管线（Upstream PR #1 · Contributed by [@Moki-fit](https://github.com/Moki-fit)）**：
  - 新增 `vfx.mjs mc`（2D 翻转书粒子条带图集 + `particle.json` + WAV + `sound_definitions` 增量合并）与 `vfx.mjs mc3d`（参数化 `poly_mesh` + ES100/ES300 GLSL + 5-Pass 深度后处理 + Python 2.7 ModSDK 运行时 + 静态校验器）。
  - VFX Studio 右侧舞台默认保持 **2D 像素** 预览，支持一键切换（打开 `mc3d` 模板自动切换）至 **3D MC** WebGL1 实时体素场景，内置 6 种 MC 3D 着色器节点、6 种深度后处理节点与 400 套 MC 3D 模板（共 2,600 套内置模板），并在无 WebGL1 环境下自动回退 2D。
- **Agent 工程化、性能/安全加固与在线演练台**：
  - 提供零依赖 MCP stdio server、Code Mode API 与 CLI 三层 Agent 入口，以及独立受限 Node 子进程 5 帧沙箱门禁、跨平台端口顺延、CI/CodeQL 安全扫描与纯 ESM GitHub Pages 在线演练台。
- **统一 AI 通道配置与跨平台一键适配**：
  - 顶部常驻「AI 配置」弹窗，支持 **本机 CLI**（自动扫描 `claude` / `codex` / `gemini`）、**OpenAI 兼容 API** 与 **Anthropic 兼容 Messages API**，内置一键「测试连通性」、SSE 流式进度、思考预算控制与全链路「取消」；`npm run doctor` / `npm run setup` 支持 Windows / macOS / Linux 一键环境适配，内置 5 套 Boss 级旗舰白模主体。

完整按时间倒序的缺陷修复与版本记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 特效展示 (Showcase)

### 旗舰像素爆发主体（2D 白模四层引擎 + 同步 DSP 音效）

| 太虚万剑归宗 (Celestial Sword Array) | 九霄雷龙降世 (Heavenly Thunder Dragon) | 终焉奇点·天蚀崩界 (Singularity Eclipse) |
| :---: | :---: | :---: |
| ![Celestial Sword Array](docs/assets/celestial_sword_array.gif) | ![Heavenly Thunder Dragon](docs/assets/heavenly_thunder_dragon.gif) | ![Singularity Eclipse](docs/assets/singularity_eclipse.gif) |

### Minecraft 3D 网格与 5-Pass 深度后处理（WebGL1 实时渲染 · by [@Moki-fit](https://github.com/Moki-fit)）

| 3D 炽焰斩击 (MC 3D Molten Slash) | 3D 水墨流金双遍斩 (MC 3D Ink & Gold Crescent) | 3D 晶盾法阵与奥术光柱 (MC 3D Hex Aegis & Beam) |
| :---: | :---: | :---: |
| ![MC 3D Molten Slash](docs/assets/mc3d_molten_slash.gif) | ![MC 3D Ink Gold Crescent](docs/assets/mc3d_ink_gold_crescent.gif) | ![MC 3D Hex Aegis Beam](docs/assets/mc3d_hex_aegis_beam.gif) |

### 经典像素特效样例

| 次元斩击 (Dimensional Slash) | 虚空黑洞 (Black Hole) | 仙侠万剑阵 (Xianxia Sword Array) |
| :---: | :---: | :---: |
| ![Dimensional Slash](docs/assets/dimensional_slash.gif) | ![Black Hole](docs/assets/black_hole.gif) | ![Xianxia Sword Array](docs/assets/xianxia_sword_array.gif) |

### VFX Studio 可视化工作室

**3D MC 着色器与 5-Pass 深度后处理实时编排**（默认 2D 像素视图，支持一键切换 `3D MC` 实时体素舞台并导出完整 RP + BP）：

![VFX Studio 3D MC Preview](docs/assets/studio_mc3d_preview.png)

**三栏节点编排与 2D 实时舞台预览**（支持纯特效 / 角色锚点预览、白模视图、序列帧与透明高清 MP4/PNG/WAV 一键导出）：

![VFX Studio Canvas](docs/assets/studio_canvas.png)

**多曲线 & 可旋转椭圆范围画板**（自由手绘自动平滑纠偏 + 稀疏锚点微调 + 中心拖拽旋转椭圆范围 + 多轨帧时间轴 + `Ctrl+Z` 撤销 + 文生特效 / 预设笔触双模式拆分）：

![Multi-Curve Sketch Studio](docs/assets/sketch_studio.png)

**右键画布文生特效节点**（按类型自动加载对应子 Skill + 静态安全门禁 + 5 帧受限沙箱视觉验收 + 实时思考/代码详情抽屉与手动接力 + 零刷新热加载 + 局部精准修改与一键撤销）：

![Text-to-VFX Popover](docs/assets/text_to_vfx.png)

---

## 核心特性

1. **正交四层白模渲染管线与组合倍增器**
   - **形态对象 (Shape / Body / Ribbon / Projectile / Beam / Emitter)**：14 种白模爆发主体 + 9 种预设笔触（共 23 种形态资产），在 `128×128` 网格输出 `0..6` 阶白模亮度层级与 2D 速度场，零颜色耦合；内置图层级空间对称（镜像 / 径向对称）、5 种融合模式与透明度、时间偏移/倍速与无缝双相循环。
   - **动态修饰 (Trait)**：13 种可叠加后处理层（残影、边缘电弧、FBM 侵蚀、故障撕裂、冲击帧、十字星芒、冲击波纹、色差分离、速度线、引力拉扯、像素抖动、热浪折射、符文环）与对应 DSP 声纹。
   - **元素粒子 (Element)**：11 种物理微粒与声学材质（火、冰、雷、毒、虚空、圣光、风、水、土、血、奥术）。
   - **7 阶色板 (Palette)**：23 套内置明度单调递增 7 阶色板 + 程序化派生引擎（色相/饱和度/色温/对比度/反相 + 6 预设，自动保障 Rec.709 亮度单调递增），一键换色即可将同一白模切换为任意风格。
2. **多曲线 & 范围分镜画板**
   - **自由手绘平滑纠正**：绘制中实时稳笔滤波，松手后自动去回钩、无收缩平滑并以 Catmull-Rom 样条渲染，支持选择模式下拖动稀疏锚点与 `Ctrl+Z` / `Cmd+Z` 多步撤销。
   - **圆 / 椭圆范围工具**：以圆心向外拖拽生成圆形（按住 `Shift`）或椭圆轮廓，支持中心平移、横纵半径缩放与自由角度旋转，专为地面法阵、冲击波、护盾等区域特效设计。
   - **双模式拆分**：**「文生特效」**模式将多条轨迹/范围坐标、时间帧与自然语言备注直接打包驱动 `body-design` + `audio-design` Skill；**「预设笔触」**模式直接渲染并保存为可复用形态预设。
3. **AI 文生特效、透明推理过程 & 精准局部修改**
   - 统一顶部「AI 配置」弹窗，支持 **本机 CLI**（自动检测 `claude` / `codex` / `gemini`，含 Codex 自定义 provider HTTP/SSE 覆写与 `~/.claude/settings.json` 第三方 Anthropic 端点流式直连）、**OpenAI 兼容 API** 与 **Anthropic 兼容 Messages API** 三通道及连通性测试。
   - 支持 **快速 / 深度** 两档生成模式、SSE 实时进度流、可展开 **「详情 ▾」** 实时抽屉、思考中 **「立即出代码」** 手动接管、失败/取消后 **「基于已思考继续生成」** 断点续跑、全链路一键取消，以及可选联读 `audio-design` Skill 生成专属 `audioFx()` 程序化 DSP 音效。
   - 内置 `// @section` 代码区块索引与 `SEARCH/REPLACE` 局部补丁修改引擎，修改后自动备份支持一键撤销回退。
   - 所有生成代码均经静态安全扫描 + 独立受限 Node 子进程 **5 帧沙箱视觉质量门禁** 实跑验收，通过后零刷新热加载至节点库与画布。
4. **遥测驱动三层程序化音效 (DSP)**
   - 由视觉渲染帧自动输出 `impact / energy / headX / headY` 遥测曲线，实时烘焙 44.1kHz 立体声 WAV 音效，并在导出透明高清 MP4 时自动封装音画同步轨道。
5. **Minecraft（NetEase / 基岩版）2D & 3D 导出桥接**
   - 支持离线导出 2D 翻转书粒子（`vfx.mjs mc`）与 3D 参数化网格 + ES100/ES300 GLSL + 5-Pass 深度后处理 + Python 2.7 ModSDK 运行时（`vfx.mjs mc3d`），内置 6 种 MC 3D 着色器与 6 种 MC 深度后处理节点，并在 Studio 内提供默认 2D、可一键切换的 `3D MC` 实时 WebGL1 预览；批量导出多模板时自动利用多核 Worker 池并行预处理。
6. **便携 WebAssembly SIMD128 与 Node.js 多核并行加速**
   - 保持零 npm 依赖与纯 ESM 架构，内置像素、无缝噪声/流场、DSP 音频三大自包含 WASM SIMD128 核（浏览器与 Node 通用、自动纯 JS 回退），并配备持久化 `worker_threads` + `SharedArrayBuffer`/`Atomics` 多核并行后端，显著加速批量渲染、联系表抽帧与 MC 3D 导出。

---

## Quick Start

### 方式 1：浏览器零安装即用（推荐 · 纯客户端独立版）

无需克隆仓库或安装 Node.js，直接打开 GitHub Pages 即可使用完整 **VFX Studio**：

- **[在线 VFX Studio](https://chaslui.github.io/anormal-vfx-pix/studio/)**：基于 **Dual-Mode `ProjectFS`** 自动运行于 **浏览器独立版**，工程与自定义色板/形态优先持久化至本机浏览器 **OPFS 高速二进制 WAL 存储**（Dedicated Worker `SyncAccessHandle` → 异步 OPFS → IndexedDB → 内存回退，支持老用户 IndexedDB 无损自动迁移与 **BakePool L2 持久化二进制像素/音频缓存**）；开箱即享完整三栏节点编排、2D 像素 + 3D MC WebGL1 实时舞台、多曲线画板、变体矩阵、浏览器原生 **WebM/MP4 / GIF / APNG / 五大引擎 Atlas / MC 3D (RP+BP) `.zip`** 直出，以及零 API Key **离线智能合成** 与 **BYOK（OpenAI / Anthropic）** 声明式 AI 生成；支持 `?template=<id>` 深链、拖拽导入 `.vfx.json` 与工作区 `.zip` 备份。
- **[交互演练台](https://chaslui.github.io/anormal-vfx-pix/)** 与 **[SDK 完整音画验收台](https://chaslui.github.io/anormal-vfx-pix/sdk/preview/viewer.html)**：快速浏览 2,600 套内置模板（支持分类/元素/搜索筛选）、体验 WASM SIMD128 实时基准与一键跳转 Studio 编辑。

### 方式 2：本地 Node 服务模式（完整磁盘工程 + 本机 AI CLI + ffmpeg MP4）

当需要读写本地磁盘工程目录、使用本机 `claude` / `codex` / `gemini` CLI、在受限 Node 沙箱中生成自定义 JS 资产插件或通过 `ffmpeg` 导出 1024×1024 透明高清 MP4 时，可启动本地 Node 服务端（`ProjectFS` 自动探测 `/api/catalog` 并切换至 **本地服务模式**）。

#### 环境要求

- **Node.js >= 20**（项目核心引擎与工作室服务端零 npm 依赖，无需 `npm install`）
- **ffmpeg**（可选，仅导出 1024×1024 高清 MP4 时需要；PNG 序列帧与 WAV 导出无需 ffmpeg）
- **AI 生成通道**（可选，以下任选其一）：
  - 本机已安装并登录 `claude` / `codex` / `gemini` CLI；或
  - 在工作室弹窗设置中填写任意 OpenAI / Anthropic 兼容 API（Base URL / API Key / Model）。

### 环境检查与一键自动适配（Windows / macOS / Linux）

```bash
git clone https://github.com/ChasLui/anormal-vfx-pix.git
cd anormal-vfx-pix

# 1. 仅检查环境（Node 版本 / ESM 配置 / 资产完整性 / ffmpeg / AI 通道 / 端口）
npm run doctor

# 2. 自动补全适配环境（自动创建目录，并通过 winget/scoop/choco/brew 自动安装缺失的 ffmpeg）
npm run setup

# （可选）若需要同时安装本机 AI CLI，可指定 claude / codex / gemini：
# node vfx-studio/sdk/cli/vfx.mjs setup --install-cli=claude
```

### 启动 VFX Studio

```bash
npm start
# 或直接运行：node vfx-studio/server.mjs
```

启动后浏览器访问（若默认端口 `4180` 被占用或受 Windows 保留端口段限制，服务会自动顺延并打印实际地址）：

```text
http://127.0.0.1:4180/app/
```

### 快速上手流程

1. **体验内置模板**：在左侧「工程文件」中打开任意 `.vfx.json` 或点击「模板库」检索全部 **2,600 套内置模板**（2,200 套 2D + 400 套 MC 3D），右侧舞台即刻播放像素动画与同步音效；支持洋葱皮 (`O`)、0.25×–2× 变速、Ping-Pong 往返、逐帧步进与实时质量遥测 HUD；打开 `mc3d` 模板自动切至 `3D MC` 视图。
2. **自由组合与程序化变体**：切换到左侧「节点库」，将任意「形态对象 / 动态修饰 / 元素粒子 / 色板 / MC 着色器 / MC 后处理」拖入画布并连线，展开节点内「高级管线 / 程序化派生」折叠区精调对称、融合、时间或色相，或点击顶栏 **「变体矩阵」** 一键探索 6 组确定性变体并应用/另存。
3. **右键文生特效**：在画布空白处点击 **鼠标右键**（或点击底部输入框），选择生成类型并输入描述（如 `紫黑空间裂隙爆发`），可在「详情 ▾」实时查看思考与代码、按需点击「立即出代码」，自动通过沙箱验收后直接热加载上画布。
4. **多曲线分镜生成主体**：在节点库点击 `+ 自定义形态（打开多曲线画板）`，绘制方向轨迹与椭圆范围、拖动底部时间轴编排先后帧、填写每条备注（如 `无数飞剑沿着这个方向汇聚`），点击 **AI 生成特效主体** 即可在画板内实时预览与试听。
5. **多格式一键导出**：在右侧舞台面板点击导出 **PNG 序列帧图集**、**WAV 音效**、**1024×1024 透明高清 MP4**、**MC 3D (RP+BP)** 资源包，或展开 **「更多导出 ▾」** 纯浏览器直出 **GIF / APNG / Aseprite JSON + 紧致图集 / Godot 4 `.tres` / Unity Atlas / Phaser 3 Atlas / CSS `@keyframes`**。

> [!TIP]
> **Codex 自定义 Provider 提示**：使用自定义 Codex provider 时，如果「测试连通性」提示响应流断开或重连，可在「AI 配置 → 本机 CLI → Codex」的 **Codex HTTP/SSE 自定义 provider** 中填写 Codex 配置里当前 `model_provider` 的 ID（例如 `custom`）。测试成功后保存，生成请求也会通过 HTTP/SSE 连接该 provider，且仅作用于工作室发起的 Codex 调用，不会改写本机 `~/.codex/config.toml`。

### SDK 命令行与全仓门禁校验

```bash
# 校验全套资产、音画一致性与模板
node vfx-studio/sdk/cli/vfx.mjs validate --all

# 一键执行完整工程门禁（skill:sync → skill:check → lint:syntax → validate:all → test [175 tests] → pages:build --check）
npm run check
```

### 导出到我的世界（NetEase / 基岩版）

支持将任意 `.vfx.json` 离线导出为资源包可直接加载的 **2D 翻转书粒子**（垂直条带图集 + `particles/*.particle.json` + WAV 音效 + `sound_definitions` 增量合并），以及 **3D 参数化网格 + ES100/ES300 GLSL + 5-Pass 深度后处理（RP + BP）**：

```bash
# 1. 导出单个 2D 翻转书粒子 → 暂存目录
node vfx-studio/sdk/cli/vfx.mjs mc vfx-studio/sdk/templates/projectile_fireball.vfx.json out/mc --ns pixvfx --frame 64

# 2. 批量导出模板（附带逐帧单图 --split，供 Mesh / UI 使用）
node vfx-studio/sdk/cli/vfx.mjs mc vfx-studio/sdk/templates out/mc --ns pixvfx --frame 64 --split

# 3. 导出单个 3D 特效包（含 RP + BP + 自动 ES100/材质/Python 静态校验）
node vfx-studio/sdk/cli/vfx.mjs mc3d vfx-studio/sdk/templates/mc3d_molten_slash.vfx.json out/mc3d --ns pixvfx
```

完整参数（`--pack`、`--anchor`、`--size`、`--fps`、`--material`、`--max-frame`）与 3D 着色器/后处理架构详见 [vfx-studio/docs/minecraft-bridge.md](vfx-studio/docs/minecraft-bridge.md)。

### Agent 集成（MCP / CLI / Code Mode）

项目内置三层零依赖 agent 入口：

```bash
# MCP stdio server（仓库根 .mcp.json 已为 Claude Code 注册）
node vfx-studio/agent/mcp.mjs

# CLI：创建 / 校验 / 渲染（含多格式导出）/ 质量体检 / 批量变体 / 色板派生 / 资产门禁 / 文生特效
node vfx-studio/sdk/cli/vfx.mjs create impact out/thunder.vfx.json --name="雷霆坠击"
node vfx-studio/sdk/cli/vfx.mjs validate --all
node vfx-studio/sdk/cli/vfx.mjs render out/thunder.vfx.json out/thunder --gif --apng --atlas=aseprite,godot,unity,phaser,css --trim
node vfx-studio/sdk/cli/vfx.mjs inspect out/thunder.vfx.json [--no-audio] [--per-frame]
node vfx-studio/sdk/cli/vfx.mjs remix out/thunder.vfx.json out/variants --count=6 --seed=42
node vfx-studio/sdk/cli/vfx.mjs batch vfx-studio/sdk/templates out/batch --gif --atlas=godot
node vfx-studio/sdk/cli/vfx.mjs palette list
node vfx-studio/sdk/cli/vfx.mjs palette derive azure --preset=cyber_shift --out=derived.json
node vfx-studio/sdk/cli/vfx.mjs check body assets/thunder.js
node vfx-studio/sdk/cli/vfx.mjs generate palette "赤金余烬" --out=palette.json
node vfx-studio/sdk/cli/vfx.mjs palette install palette.json
```

```js
// Code Mode：在任意 Node 进程中直接调用（亦支持包导出 "anormal-vfx-pix/agent"）
import * as vfx from "./vfx-studio/agent/api.mjs";
const { file } = vfx.createFile({ preset: "impact", name: "雷霆坠击" });
const report = vfx.inspectFile(file);
const preview = vfx.renderPreviewFile(file);
const out = vfx.renderFile(file, { outDir: "out/thunder", gif: true, atlas: ["aseprite", "godot"], trim: true });
```

MCP 工具（16 项）：`vfx_catalog` / `vfx_validate` / `vfx_create` / `vfx_render` / `vfx_export_mc3d` / `vfx_preview` / `vfx_inspect` / `vfx_remix` / `vfx_batch` / `vfx_derive_palette` / `vfx_check_asset` / `vfx_install_asset` / `vfx_install_palette` / `vfx_generate`（支持 `resumeThinking` / `resumeCode` 思考草稿续跑）/ `vfx_job`（支持轮询、取消与 `handoff` 手动接管直出代码）/ `vfx_run`。
Node 批量离线渲染还可直接导入 `vfx-studio/sdk/node/parallel.mjs` 调用多核并行管线。Agent 契约见 [AGENTS.md](AGENTS.md)，API 参考见 [vfx-studio/agent/README.md](vfx-studio/agent/README.md)。修改 `vfx-studio/sdk` 后运行 `npm run skill:sync` 同步 Skill 副本，或直接执行 `npm run check` 运行全量门禁。

#### 浏览器原生 W3C WebMCP 集成（在线 Studio & 演练台）

项目内置零依赖、严格浏览器安全的 W3C WebMCP 引擎与 LRU/并发去重加速器（[vfx-studio/sdk/webmcp/index.js](vfx-studio/sdk/webmcp/index.js)，包导出 `"anormal-vfx-pix/webmcp"`），优先对接 `document.modelContext` 并兼容 `navigator.modelContext`：

- **10 项核心工具**：`vfx_catalog` / `vfx_validate` / `vfx_create` / `vfx_derive_palette` / `vfx_preview` / `vfx_inspect` / `vfx_remix` / `vfx_export` / `vfx_batch_execute` / `vfx_webmcp_stats`。
- **零首屏回退惰性桥接**：在线 VFX Studio（[vfx-studio/app/webmcp-bridge.js](vfx-studio/app/webmcp-bridge.js)）与 GitHub Pages 演练台（[site/webmcp-bridge.js](site/webmcp-bridge.js)）均在首屏后按宿主优先或浏览器空闲时机懒加载注册实时工具（`studio_*` / `site_*`），共享 `BakePool` / `clipCache` 与模板合集缓存。

更多版本迭代与 Bug 修复记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 性能架构与实测基准 (Performance & WASM SIMD128)

在保持 **零 npm 依赖、纯 ESM、浏览器与 Node >= 20 同构** 的前提下，引擎通过 **PR #6（UKL 启发式零分配 ESM 优化）** 与 **PR #7（便携 WASM SIMD128 + Node.js `worker_threads` 并行后端）** 形成三层加速体系：

- **三大自包含 WASM SIMD128 核**（由 `scripts/wasm-src/{noise_png,pixel,audio}.c` 经 `zig cc -target wasm32-freestanding -O3 -msimd128 -nostdlib` 编译，运行 `npm run wasm:build` 可一键复现）：
  - `vfx-studio/sdk/core/wasm-pixel.js`（内嵌 ~80 KB WASM，`isWasmPixelReady()`）：像素光栅化、距离场、暗边与合成热点；
  - `vfx-studio/sdk/core/wasm-noise.js`（内嵌 ~46.5 KB WASM，`getWasmNoisePng()`）：256×256 四方连续噪声、Curl Flowmap 与 CRC32；
  - `vfx-studio/sdk/audio/wasm-audio.js`（内嵌 ~107 KB WASM，`HAS_WASM_AUDIO`）：DSP 滤波、元素/修饰声纹、限幅与 PCM16 编码。
  - 所有浏览器分发目录（`vfx-studio/sdk/{assets,audio,character,core,export,preview,schema,stage,templates}`）严格**零 `node:*` 导入与未保护 `Buffer` 引用**，遇到不支持 WASM SIMD128 或设置 `VFX_NO_WASM=1` 时自动无损回退纯 JS。
- **Node.js 持久化多核并行后端**（`vfx-studio/sdk/node/{worker-pool,render-worker,parallel}.mjs` + `sdk/core/pipeline.js` 浏览器安全钩子）：
  - 基于 `.unref()` 持久化 `worker_threads` 与 `SharedArrayBuffer` / `Atomics` 缓存行间隔独立门铃槽，主线程作为 shard 0 共同参与计算，默认启用 `min(7, cpus - 1)` 个 worker + 主线程（不阻塞进程正常退出）。
  - `vfx-studio/sdk/mc3d/exporter.js` 在导出多套 MC 3D 模板时自动调用 Worker 池并行执行 CPU 预处理，同时在主线程保留安全文件写入与符号链接边界校验。

### 实测基准（Apple M1 Max 8P+2E · Node v24.22.2）

> 对比基线：`71b9955b`（PR #6/#7 之前），预热后 `RUNS=5` 取均值。一致性验收：15 套内置 2D 模板与 30 张预览 PNG **0 像素差异**，噪声/流场贴图 **SHA-256 位级一致**，音频最大 RMS 差异 `0.537%` / 最小包络余弦相似度 `0.99928`。

| 基准项 | 基线 (`71b9955b`) | 1T WASM SIMD128 | 多核并行 (8T) | 加速比 |
| :--- | :---: | :---: | :---: | :---: |
| 256×256 噪声 + 流场（热缓存） | 65.96 ms | **0.026 ms** | — | **~2,537×** |
| 256×256 噪声 + 流场（冷烘焙） | 66.84 ms | **1.12 ms** | — | **59.5×** |
| 4× 预览联系表（15 模板） | 211.61 ms | 36.36 ms | **14.11 ms** (batch) | **15.0×** |
| MC 3D 导出（3 模板，含落盘与静态校验） | 410.30 ms | — | **35.28 ms** | **11.6×** |
| DSP 音频合成（15 模板） | 147.66 ms | **14.38 ms** | — | **10.3×** |
| 端到端 15 模板像素管线 | 338.21 ms | 106.04 ms | **44.33 ms** (batch) | **7.63×** |
| 像素渲染（15 模板） | 155.02 ms | 76.20 ms | 33.98 ms (sync) / **26.75 ms** (batch) | **5.79×** |
| WAV 编码（15 模板） | 7.50 ms | **2.02 ms** | — | **3.72×** |
| 单帧预览（15 模板） | 41.08 ms | **11.74 ms** | — | **3.50×** |
| PNG 前后双层编码（15 模板） | 28.03 ms | **13.45 ms** | — | **2.08×** |

### 环境变量与 Node 并行 API

```bash
# 禁用 WASM SIMD128，强制走纯 JS 回退路径（调试 / A/B 对比）
VFX_NO_WASM=1 node vfx-studio/sdk/cli/vfx.mjs validate --all

# 控制 Node worker_threads 数量：0 关闭并行，N 指定 worker 线程数（默认 min(7, cpus - 1)）
VFX_WORKERS=4 node vfx-studio/sdk/cli/vfx.mjs mc3d vfx-studio/sdk/templates out/mc3d --ns pixvfx

# 修改 scripts/wasm-src/*.c 后一键重新编译并写回三大 WASM 模块（需本机安装 zig）
npm run wasm:build
```

```js
import {
  registerNodeParallelBackend,
  renderPipelineBatchParallel,
  shutdownWorkerPool
} from "./vfx-studio/sdk/node/parallel.mjs";

// 可选：让单工程 renderClip / renderClipFrames 也启用同步多核并行
registerNodeParallelBackend();

// 跨核批量端到端渲染（画帧 + 音效 + PNG/WAV 编码）
const results = renderPipelineBatchParallel([
  "vfx-studio/sdk/templates/projectile_fireball.vfx.json",
  "vfx-studio/sdk/templates/aoe_gravity.vfx.json"
]);

// 可选：任务结束后显式释放持久化 Worker 池（池内线程已 .unref()，进程可自然退出）
shutdownWorkerPool();
```

---

## 目录结构

```text
.
├── vfx-studio/                     # VFX Studio 工作室与核心零依赖引擎
│   ├── server.mjs                  # 本地 HTTP + 文件系统 + AI 生成 + MP4/MC3D 导出服务
│   ├── ai/                         # AI 文生特效管道、代码区块索引与 5 帧受限沙箱
│   ├── app/                        # 双模式前端 Studio（节点画布 / 曲线画板 / 2D·3D 舞台 / browser-fs IndexedDB / browser-ai / 变体矩阵）
│   ├── sdk/                        # 零依赖纯 ESM 四层像素特效与 DSP 音效 SDK
│   │   ├── core/                   # IndexSurface、管线倍增器、合成器、色板派生、质量遥测、变体引擎与 WASM SIMD128 核
│   │   ├── export/                 # 零依赖浏览器安全导出 SDK（GIF89a / APNG / ZIP / 紧致雪碧图 + 5 引擎清单）
│   │   ├── assets/                 # 23 色板 / 11 元素 / 13 特性 / 9 笔触 / 14 主体与 6+6 MC 着色器/后处理
│   │   ├── audio/                  # 遥测驱动三层程序化 DSP 音频合成引擎与 wasm-audio SIMD128 核
│   │   ├── mc3d/                   # Minecraft 3D 参数化网格、ES100/ES300 GLSL、Python 运行时、浏览器安全 pack-builder 与校验器
│   │   ├── templates/              # 2,600 套内置特效工程模板（2,200 套 2D + 400 套 MC 3D：26 套核心 .vfx.json + 确定性目录引擎）
│   │   ├── webmcp/                 # 零依赖浏览器安全 W3C WebMCP 核心运行时、10 项工具与 LRU/并发加速器
│   │   ├── cli/                    # CLI 批量校验、渲染、体检、变体、批处理、色板派生、doctor 与 MC 2D/3D 导出
│   │   └── node/                   # Node 渲染、PNG/WAV/GIF/APNG/Atlas 编码与 worker_threads 多核并行后端（parallel.mjs）
│   ├── agent/                      # Agent API、MCP server 与 Code Mode worker
│   └── docs/                       # 像素特效设计原则 + Minecraft 桥接文档
├── scripts/                        # 仓库工程脚本与 WASM 源码
│   ├── wasm-src/                   # C 源码（pixel.c / noise_png.c / audio.c），经 npm run wasm:build 编译
│   ├── build-wasm*.mjs             # zig cc WASM SIMD128 构建与 ESM 封装脚本
│   ├── check-repo.mjs              # 语法、确定性随机、浏览器边界、Schema、链接与 @section 门禁（npm run lint:syntax）
│   └── build-pages.mjs             # GitHub Pages 静态站点与 /studio/ 构建及零 node:* 导入校验
├── .agents/skills/                 # AI 锻造配套子 Skill（body/texture/trait/element/audio-design）
├── .mcp.json                       # Claude Code 项目级 MCP 注册
├── AGENTS.md                       # Agent 工程契约（MCP / CLI / Code Mode）
└── docs/assets/                    # README 展示用动图与界面截图
```

---

## 贡献者 (Contributors)

感谢为 **Anormal VFX Pix** 贡献代码、特效管线与改进建议的开发者：

| 贡献者 | 主要贡献 |
| :--- | :--- |
| **[@AlanUncommon](https://github.com/AlanUncommon)** | 项目发起人与核心作者：四层白模像素特效引擎、程序化 DSP 音效引擎、VFX Studio 节点画布、多曲线/椭圆画板、统一 AI 锻造与 5 帧沙箱管线、跨平台 `doctor`/`setup` CLI |
| **[@Moki-fit](https://github.com/Moki-fit)** | **Upstream PR #1**：集成 Minecraft（NetEase / 基岩版）2D 翻转书粒子导出（`vfx.mjs mc`）、3D 参数化网格 / ES100 GLSL / 5-Pass 深度后处理 / Python 2.7 ModSDK 导出管线（`vfx.mjs mc3d`）及 WebGL1 实时 `3D MC` 舞台预览 |
| **[@ZYM-GAME](https://github.com/ZYM-GAME)** | **Upstream PR #2**：支持 Codex 自定义 provider 通过单次 `-c model_providers.<id>.supports_websockets=false` 切换 HTTP/SSE 流式连接，补充 provider ID 安全白名单校验、Codex 断流超时诊断提示与连通测试模型回显修正 |

---

## License

MIT

---

## 交流群

欢迎加入 **AnormalVFX 微信交流群**，交流像素特效创作、多曲线编排玩法、AI 通道配置与功能反馈：

<div align="center">
  <img src="docs/assets/wechat_group_qr.jpg" alt="AnormalVFX 微信交流群二维码" width="260" />
  <p>微信扫码加入「AnormalVFX交流群1」（如二维码过期，可在 Issues 中留言提醒更新）</p>
</div>
