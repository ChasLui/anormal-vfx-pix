# Anormal VFX Pix — 白模四层可组合像素特效引擎与 AI 锻造工作室

[![CI](https://github.com/ChasLui/anormal-vfx-pix/actions/workflows/ci.yml/badge.svg)](https://github.com/ChasLui/anormal-vfx-pix/actions/workflows/ci.yml)
[![Deploy GitHub Pages](https://github.com/ChasLui/anormal-vfx-pix/actions/workflows/pages.yml/badge.svg)](https://chaslui.github.io/anormal-vfx-pix/)
[![CodeQL](https://github.com/ChasLui/anormal-vfx-pix/actions/workflows/codeql.yml/badge.svg)](https://github.com/ChasLui/anormal-vfx-pix/actions/workflows/codeql.yml)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-339933)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

> **在线演练台 (GitHub Pages)**：[https://chaslui.github.io/anormal-vfx-pix/](https://chaslui.github.io/anormal-vfx-pix/) · [SDK 完整音画验收台](https://chaslui.github.io/anormal-vfx-pix/sdk/preview/viewer.html)（纯浏览器 ESM 实时渲染 + 44.1 kHz DSP 音效）

**零外部依赖、纯 ES Module** 的程序化像素游戏特效（Pixel VFX）与同步程序化音效（DSP SFX）创作系统。  
采用**「色板 → 元素粒子 → 动态修饰 → 形态对象」**正交四层白模架构，内置可视化节点编排器 **VFX Studio**、多曲线/可旋转椭圆分镜画板、AI 文生特效管道、Agent 工程入口（MCP / Code Mode / CLI）以及 **Minecraft（NetEase / 基岩版）2D/3D 导出与 WebGL1 实时预览管线**。

---

## 最新更新说明 (What's New)

- **Codex 自定义 Provider HTTP/SSE 流式兼容（PR #2 · Contributed by [@ZYM-GAME](https://github.com/ZYM-GAME)）**：
  - 在「AI 配置 → 本机 CLI → Codex」中新增可选的 **Codex HTTP/SSE 自定义 provider** 配置项，调用 `codex exec` 时以单次 `-c model_providers.<id>.supports_websockets=false` 覆写为 HTTP/SSE（不修改本机 `~/.codex/config.toml`），解决自定义 WebSocket provider 断流重连导致连通测试或生成超时的问题，并在日志命中流断开时给出针对性排查指引。
- **打破 AI 生成黑盒（实时详情抽屉、手动出代码、思考草稿接续）**：
  - 文生特效弹窗与多曲线画板支持随时展开 **「详情 ▾」** 实时查看思考过程、生成代码与阶段日志；思考阶段可随时点击 **「立即出代码」** 跳过剩余思考直出代码；中断或失败后自动保留可微调的思考方案并支持 **「基于已思考继续生成」**；自动识别 `~/.claude/settings.json` 中的第三方 Anthropic 兼容端点走流式直连。
- **Minecraft 2D/3D 桥接与 5-Pass 深度后处理管线（PR #1 · Contributed by [@Moki-fit](https://github.com/Moki-fit)）**：
  - 新增 `vfx.mjs mc`（2D 翻转书粒子条带图集 + `particle.json` + WAV + `sound_definitions` 增量合并）与 `vfx.mjs mc3d`（参数化 `poly_mesh` + ES100/ES300 GLSL + 5-Pass 深度后处理 + Python 2.7 ModSDK 运行时 + 静态校验器）。
  - VFX Studio 右侧舞台默认保持 **2D 像素** 预览，支持一键切换（打开 `mc3d` 模板自动切换）至 **3D MC** WebGL1 实时体素场景，内置 6 种 MC 3D 着色器节点、6 种深度后处理节点与 3 套 MC 3D 模板（共 18 套内置模板），并在无 WebGL1 环境下自动回退 2D。
- **Agent 工程化、性能/安全加固与在线演练台**：
  - 提供零依赖 MCP stdio server、Code Mode API 与 CLI 三层 Agent 入口，以及独立受限 Node 子进程 5 帧沙箱门禁、跨平台端口顺延、CI/CodeQL 安全扫描与纯 ESM GitHub Pages 在线演练台。
- **统一 AI 通道配置与跨平台一键适配**：
  - 顶部常驻「AI 配置」弹窗，支持 **本机 CLI**（自动扫描 `claude` / `codex` / `gemini`）、**OpenAI 兼容 API** 与 **Anthropic 兼容 Messages API**，内置一键「测试连通性」、SSE 流式进度、思考预算控制与全链路「取消」；`npm run doctor` / `npm run setup` 支持 Windows / macOS / Linux 一键环境适配，内置 5 套 Boss 级旗舰白模主体。

完整按时间倒序的缺陷修复与版本记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 特效展示 (Showcase)

### 旗舰像素爆发主体（2D 白模四层引擎 + 同步 DSP 音效）

| 太虚万剑归宗 (Celestial Sword Array) | 九天雷龙降世 (Heavenly Thunder Dragon) | 终焉奇点·天蚀崩界 (Singularity Eclipse) |
| :---: | :---: | :---: |
| ![Celestial Sword Array](docs/assets/celestial_sword_array.gif) | ![Heavenly Thunder Dragon](docs/assets/heavenly_thunder_dragon.gif) | ![Singularity Eclipse](docs/assets/singularity_eclipse.gif) |

### Minecraft 3D 网格与 5-Pass 深度后处理（WebGL1 实时渲染 · by [@Moki-fit](https://github.com/Moki-fit)）

| 3D 炽焰斩击 (MC Molten Slash) | 3D 水墨流金月刃 (MC Ink & Gold Crescent) | 3D 六边形晶盾与光束 (MC Hex Aegis & Beam) |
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

1. **正交四层白模渲染管线**
   - **形态对象 (Shape / Body / Ribbon / Projectile / Beam / Emitter)**：只负责 `128×128` 网格上的 `0..6` 阶白模亮度层级与 2D 速度场，零颜色耦合。
   - **动态修饰 (Trait)**：拖尾残影、边缘电弧、FBM 侵蚀、星芒闪光等可叠加后处理层。
   - **元素粒子 (Element)**：火、冰、雷、毒、虚空、圣光等物理微粒与声学材质。
   - **7 阶色板 (Palette)**：明度单调递增的 7 阶像素色板，一键换色即可将同一白模切换为任意元素风格。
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
   - 支持离线导出 2D 翻转书粒子（`vfx.mjs mc`）与 3D 参数化网格 + ES100/ES300 GLSL + 5-Pass 深度后处理 + Python 2.7 ModSDK 运行时（`vfx.mjs mc3d`），内置 6 种 MC 3D 着色器与 6 种 MC 深度后处理节点，并在 Studio 内提供默认 2D、可一键切换的 `3D MC` 实时 WebGL1 预览。

---

## Quick Start

### 环境要求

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

1. **体验内置模板**：在左侧「工程文件」中打开任意 `.vfx.json`（15 套 2D + 3 套 MC 3D 模板），右侧舞台即刻播放像素动画与同步音效；打开 `mc3d` 模板自动切至 `3D MC` 视图。
2. **自由组合节点**：切换到左侧「节点库」，将任意「形态对象 / 动态修饰 / 元素粒子 / 色板 / MC 着色器 / MC 后处理」拖入画布并连线，实时预览换色与叠加效果。
3. **右键文生特效**：在画布空白处点击 **鼠标右键**（或点击底部输入框），选择生成类型并输入描述（如 `紫黑空间裂隙爆发`），可在「详情 ▾」实时查看思考与代码、按需点击「立即出代码」，自动通过沙箱验收后直接热加载上画布。
4. **多曲线分镜生成主体**：在节点库点击 `+ 自定义形态（打开多曲线画板）`，绘制方向轨迹与椭圆范围、拖动底部时间轴编排先后帧、填写每条备注（如 `无数飞剑沿着这个方向汇聚`），点击 **AI 生成特效主体** 即可在画板内实时预览与试听。
5. **导出成品**：在右侧舞台面板点击导出 **PNG 序列帧图集**、**WAV 音效**、**1024×1024 透明高清 MP4** 或 **MC 3D (RP+BP)** 资源包。

> [!TIP]
> **Codex 自定义 Provider 提示**：使用自定义 Codex provider 时，如果「测试连通性」提示响应流断开或重连，可在「AI 配置 → 本机 CLI → Codex」的 **Codex HTTP/SSE 自定义 provider** 中填写 Codex 配置里当前 `model_provider` 的 ID（例如 `custom`）。测试成功后保存，生成请求也会通过 HTTP/SSE 连接该 provider，且仅作用于工作室发起的 Codex 调用，不会改写本机 `~/.codex/config.toml`。

### SDK 命令行校验

```bash
node vfx-studio/sdk/cli/vfx.mjs validate --all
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

# CLI：创建 / 校验 / 渲染 / 资产门禁 / 文生特效
node vfx-studio/sdk/cli/vfx.mjs create impact out/thunder.vfx.json --name="雷霆坠击"
node vfx-studio/sdk/cli/vfx.mjs validate --all
node vfx-studio/sdk/cli/vfx.mjs render out/thunder.vfx.json out/thunder
node vfx-studio/sdk/cli/vfx.mjs check body assets/thunder.js
node vfx-studio/sdk/cli/vfx.mjs generate palette "赤金余烬" --out=palette.json
node vfx-studio/sdk/cli/vfx.mjs palette install palette.json
```

```js
// Code Mode：在任意 Node 进程中直接调用
import * as vfx from "./vfx-studio/agent/api.mjs";
const { file } = vfx.createFile({ preset: "impact", name: "雷霆坠击" });
const preview = vfx.renderPreviewFile(file);
const out = vfx.renderFile(file, { outDir: "out/thunder" });
```

MCP 工具：`vfx_catalog` / `vfx_validate` / `vfx_create` / `vfx_render` / `vfx_preview` / `vfx_check_asset` / `vfx_install_asset` / `vfx_install_palette` / `vfx_generate` / `vfx_job` / `vfx_run`。
Agent 契约见 [AGENTS.md](AGENTS.md)，API 参考见 [vfx-studio/agent/README.md](vfx-studio/agent/README.md)。修改 `vfx-studio/sdk` 后运行 `npm run skill:sync` 同步 Skill 副本。

更多版本迭代与 Bug 修复记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 目录结构

```text
.
├── vfx-studio/                     # VFX Studio 工作室与核心零依赖引擎
│   ├── server.mjs                  # 本地 HTTP + 文件系统 + AI 生成 + MP4/MC3D 导出服务
│   ├── ai/                         # AI 文生特效管道、代码区块索引与 5 帧受限沙箱
│   ├── app/                        # 前端可视化节点画布、多曲线画板、2D/3D MC 舞台预览与实时追踪抽屉
│   ├── sdk/                        # 零依赖纯 ESM 四层像素特效与 DSP 音效 SDK
│   │   ├── core/                   # IndexSurface、贝塞尔/样条、管线、合成器、自定义形态引擎与噪声烘焙
│   │   ├── assets/                 # 内置色板、元素粒子、动态修饰、笔触、主体与 MC 着色器/后处理
│   │   ├── audio/                  # 遥测驱动三层程序化 DSP 音频合成引擎
│   │   ├── mc3d/                   # Minecraft 3D 参数化网格、ES100/ES300 GLSL、Python 运行时与校验器
│   │   ├── templates/              # 18 套内置特效工程模板（15 套 2D + 3 套 MC 3D）
│   │   ├── cli/                    # CLI 批量校验、渲染、资产门禁、doctor 与 MC 2D/3D 导出
│   │   └── node/                   # Node 渲染与 PNG / WAV 编码
│   ├── agent/                      # Agent API、MCP server 与 Code Mode worker
│   └── docs/                       # 像素特效设计原则 + Minecraft 桥接文档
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
| **[@Moki-fit](https://github.com/Moki-fit)** | **PR #1**：集成 Minecraft（NetEase / 基岩版）2D 翻转书粒子导出（`vfx.mjs mc`）、3D 参数化网格 / ES100 GLSL / 5-Pass 深度后处理 / Python 2.7 ModSDK 导出管线（`vfx.mjs mc3d`）及 WebGL1 实时 `3D MC` 舞台预览 |
| **[@ZYM-GAME](https://github.com/ZYM-GAME)** | **PR #2**：支持 Codex 自定义 provider 通过单次 `-c model_providers.<id>.supports_websockets=false` 切换 HTTP/SSE 流式连接，补充 provider ID 安全白名单校验、Codex 断流超时诊断提示与连通测试模型回显修正 |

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
