# Anormal VFX Pix — 白模四层可组合像素特效引擎与 AI 锻造工作室

[![CI](https://github.com/ChasLui/anormal-vfx-pix/actions/workflows/ci.yml/badge.svg)](https://github.com/ChasLui/anormal-vfx-pix/actions/workflows/ci.yml)
[![Deploy GitHub Pages](https://github.com/ChasLui/anormal-vfx-pix/actions/workflows/pages.yml/badge.svg)](https://chaslui.github.io/anormal-vfx-pix/)
[![CodeQL](https://github.com/ChasLui/anormal-vfx-pix/actions/workflows/codeql.yml/badge.svg)](https://github.com/ChasLui/anormal-vfx-pix/actions/workflows/codeql.yml)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-339933)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

> **在线演练台 (GitHub Pages)**：[https://chaslui.github.io/anormal-vfx-pix/](https://chaslui.github.io/anormal-vfx-pix/) · [SDK 完整音画验收台](https://chaslui.github.io/anormal-vfx-pix/sdk/preview/viewer.html)（纯浏览器 ESM 实时渲染 + 44.1 kHz DSP 音效）

**零外部依赖、纯 ES Module** 的程序化像素游戏特效（Pixel VFX）与同步程序化音效（DSP SFX）创作系统。  
采用**「色板 → 元素粒子 → 动态修饰 → 形态对象」**正交四层白模架构，内置可视化节点编排器 **VFX Studio**、多曲线/可旋转椭圆分镜画板、AI 文生特效管道与 Agent Skill。

---

## 特效展示 (Showcase)

### 程序化像素特效样例（原生像素渲染 + 同步 DSP 音效）

| 次元斩击 (Dimensional Slash) | 虚空黑洞 (Black Hole) | 仙侠万剑阵 (Xianxia Sword Array) |
| :---: | :---: | :---: |
| ![Dimensional Slash](docs/assets/dimensional_slash.gif) | ![Black Hole](docs/assets/black_hole.gif) | ![Xianxia Sword Array](docs/assets/xianxia_sword_array.gif) |

### VFX Studio 可视化工作室

**三栏节点编排与实时舞台预览**（支持纯特效 / 角色锚点预览、白模视图、序列帧与透明高清 MP4/PNG/WAV 一键导出）：

![VFX Studio Canvas](docs/assets/studio_canvas.png)

**多曲线 & 可旋转椭圆范围画板**（自由手绘 100% 平滑样条 + 稀疏锚点微调 + 中心拖拽旋转椭圆范围 + `Ctrl+Z` 撤销 + 文生特效 / 预设笔触双模式拆分）：

![Multi-Curve Sketch Studio](docs/assets/sketch_studio.png)

**右键画布文生特效节点**（按类型自动加载对应子 Skill + 静态安全门禁 + 5 帧沙箱验收 + 零刷新热加载 + 局部精准修改与一键撤销）：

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
3. **AI 文生特效 & 精准局部修改**
   - 支持 **本机 CLI**（`claude` / `codex` / `gemini`）与 **OpenAI / Anthropic 兼容 HTTP API** 双通道。
   - 支持 **快速 / 深度** 两档生成模式、可选联读 `audio-design` Skill 生成专属 `audioFx()` 程序化 DSP 音效。
   - 内置 `// @section` 代码区块索引与 `SEARCH/REPLACE` 局部补丁修改引擎，修改后自动备份支持一键撤销回退。
   - 所有生成代码均经静态安全扫描 + 独立受限 Node 子进程 5 帧沙箱实跑验收，通过后零刷新热加载至节点库与画布。
4. **遥测驱动三层程序化音效 (DSP)**
   - 由视觉渲染帧自动输出 `impact / energy / headX / headY` 遥测曲线，实时烘焙 44.1kHz 立体声 WAV 音效，并在导出透明高清 MP4 时自动封装音画同步轨道。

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
git clone https://github.com/AlanUncommon/anormal-vfx-pix.git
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

启动后浏览器访问：

```text
http://127.0.0.1:4180/app/
```

### 快速上手流程

1. **体验内置模板**：在左侧「工程文件」中打开任意 `.vfx.json`，右侧舞台即刻播放像素动画与同步音效。
2. **自由组合节点**：切换到左侧「节点库」，将任意「形态对象 / 动态修饰 / 元素粒子 / 色板」拖入画布并连线，实时预览换色与叠加效果。
3. **右键文生特效**：在画布空白处点击 **鼠标右键**（或点击底部输入框），选择生成类型并输入描述（如 `紫黑空间裂隙爆发`），自动生成并通过沙箱验收后直接热加载上画布。
4. **多曲线分镜生成主体**：在节点库点击 `+ 自定义形态（打开多曲线画板）`，绘制方向轨迹与椭圆范围、拖动底部时间轴编排先后帧、填写每条备注（如 `无数飞剑沿着这个方向汇聚`），点击 **AI 生成特效主体** 即可在画板内实时预览与试听。
5. **导出成品**：在右侧舞台面板点击导出 **PNG 序列帧图集**、**WAV 音效** 或 **1024×1024 透明高清 MP4**。

### SDK 命令行校验

```bash
node vfx-studio/sdk/cli/vfx.mjs validate --all
```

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
│   ├── server.mjs                  # 本地 HTTP + 文件系统 + AI 生成 + MP4 导出服务
│   ├── ai/                         # AI 文生特效管道、代码区块索引与 5 帧受限沙箱
│   ├── app/                        # 前端可视化节点画布、多曲线画板、舞台预览与 Web Worker
│   ├── sdk/                        # 零依赖纯 ESM 四层像素特效与 DSP 音效 SDK
│   │   ├── core/                   # IndexSurface、贝塞尔/样条、管线、合成器、自定义形态引擎
│   │   ├── assets/                 # 内置色板、元素粒子、动态修饰、条带笔触与爆发主体
│   │   ├── audio/                  # 遥测驱动三层程序化 DSP 音频合成引擎
│   │   ├── templates/              # 15 套内置战斗特效工程模板
│   │   ├── cli/                    # CLI 批量校验、渲染、资产门禁与 doctor
│   │   └── node/                   # Node 渲染与 PNG / WAV 编码
│   ├── agent/                      # Agent API、MCP server 与 Code Mode worker
│   └── docs/                       # 像素特效设计原则文档
├── .agents/skills/                 # AI 锻造配套子 Skill（body/texture/trait/element/audio-design）
├── .mcp.json                       # Claude Code 项目级 MCP 注册
├── AGENTS.md                       # Agent 工程契约（MCP / CLI / Code Mode）
└── docs/assets/                    # README 展示用动图与界面截图
```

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
