---
name: craft-pixel-vfx-composable
description: V9 白模音画四层可组合像素特效锻造 Skill（内置零依赖纯 ES Module SDK、CLI、16 项 MCP 工具与 Code Mode API）。采用「色板 → 元素粒子 → 动态修饰 → 形态对象」正交四层链路与对称/融合/时间重映射/无缝循环/色板派生倍增器；内置 23 色板 / 11 元素 / 13 修饰 / 9 笔触 / 14 主体 / 2,600 模板（2,200 2D + 400 MC 3D）、零依赖 GIF/APNG/五引擎图集导出 SDK、质量遥测与程序化变体引擎、多曲线画板任务包（vfx-sketch-request/1）与遥测驱动三层 DSP 音效引擎。
---

# Craft Pixel VFX Composable (V9 · 统一四层对象体系 SDK 框架版)

**核心理念**：Skill 内置引擎无关的纯 ES Module 微框架（`sdk/`）与可执行 CLI（`sdk/cli/vfx.mjs`）。所有像素特效均由正交的 **4 组对象** 自由组合合成，**着色权 100% 归属色板**，**运动曲线（`data.motion`）作为形态对象的内置属性**（不再作为独立节点），项目目录完全自由组织。

```text
[ 色板 Palette ] ──► [ 元素粒子 Element ] ──► [ 动态修饰 Trait ] ──► [ 形态对象 Shape ] ──► PNG 序列 + 16-bit WAV
       │                       │                                          ▲
       └───────────────────────┴────────（也可直接接入形态对象）──────────────┘
```

- **形态对象（Shape）**：特效的几何与运动骨架（`custom_shape` 多曲线自定义形态 / `ribbon` 条带斩击 / `body` 爆发主体 / `projectile` 弹道飞行 / `beam` 激光射线 / `emitter` 无缝循环状态），内置 **9 种预设笔触 + 14 种白模爆发主体**（共 23 种形态资产）与 **2,600 套模板**（2,200 套 2D + 400 套 MC 3D，含 26 套核心磁盘 `.vfx.json` + 确定性目录引擎 `sdk/templates/index.js`），统一写 `0..6` 灰阶白模；内置 `data.motion` 贝塞尔运动路径，并支持图层级 **空间对称 (`mirrorX/mirrorY/radialSymmetry`)、融合模式 (`over/max/add/subtract/mask`)、透明度 (`opacity`)、时间重映射 (`timeOffset/timeScale`) 与双相无缝循环 (`seamlessLoop`)**。
- **动态修饰（Trait）**：**13 种** 像素级阶段后置加工（残影 / 边缘电弧 / FBM 侵蚀 / 故障撕裂 / 冲击帧 / 十字星芒 / 冲击波纹 / 色差分离 / 速度线 / 引力拉扯 / 像素抖动 / 热浪折射 / 符文环），均配对应 DSP 声纹，可多接串联。
- **元素粒子（Element）**：**11 种** 纯物理微粒与声学材质（火 / 冰 / 雷 / 毒 / 虚空 / 圣辉 / 风 / 水 / 土 / 血 / 奥术），**不再隐式覆盖主体色板**；可接收上游 `色板` 独立分色（未接色板时继承主体色板），既可连给动态修饰，也可直接连给形态对象。
- **色板（Palette）**：唯一着色权；内置 **23 套** 7 阶像素色板（7 套经典 + 11 套元素 + 5 套高表现设计师色板），支持选主色自动生成亮度单调的自定义色板（`generateMonotonicPalette`）及 **程序化色板派生**（`sdk/core/palette-derive.js`：色相/饱和度/色温/对比度/反相 + 6 预设，自动保障 Rec.709 亮度单调递增）。

---

## 一、标准执行闭环（SOP · 必须严格按序推进，禁止跳步）

```text
Step 0 盘点现有资产 ──► Step 1 锁定任务类型与文件清单 ──► Step 2 视觉+声纹双子Skill联读
        ▲                                                              │
        │ (校验失败则原地修复)                                          ▼
Step 5 自动门禁校验 (vfx.mjs validate) ◄── Step 4 同步声纹实现 ◄── Step 3 白模实现与注册
        │ (ok: true 且 audioParityChecked: true)
        ▼
Step 6 离线渲染 / 内置预览器交付（严禁自写 HTML）
```

1. **Step 0 · 盘点现有资产（防重复造轮子）**
   - 执行 `node sdk/cli/vfx.mjs list`，核对现有 `texture`（9 种预设笔触）/ `body`（14 种爆发主体）/ `trait`（13 种动态修饰）/ `element`（11 种元素粒子）/ `palette`（23 套色板）是否已满足需求。
2. **Step 1 · 锁定任务类型与最小文件清单**
   - **A 类（新增/修改原子资产）**：`1 个视觉插件文件` + `1 处注册入口` + `1 处声纹实现`（严禁顺手改 `sdk/core/` 内核或自写 HTML）。
   - **B 类（组合现有资产产出 `.vfx.json` 特效文件）**：产出符合 [sdk/schema/vfx-file.schema.json](./sdk/schema/vfx-file.schema.json)（`format: "vfx-file/1"`、`pipeline: "pixel"`）的 `.vfx.json` 到任意项目目录，经 `vfx.mjs validate <file.vfx.json>` 校验后调用 `vfx.mjs render`，直接跳至 Step 6。
   - **C 类（从多曲线画板任务包生成高精度主体）**：读取 Studio 导出的 `projects/.sketch-requests/*.json`（`format: "vfx-sketch-request/1"`），按下方「一点五节」专项流程锻造为 `sdk/assets/bodies/index.js` 新主体插件或优化后的 `custom_shape` 预设。
   - **D 类（部署框架到目标项目）**：整体拷贝 `sdk/` 目录即可。
3. **Step 2 · 强制联读子 Skill（先视觉、后声纹）**
   - 按下方路由表读取 **1 个对应视觉子 Skill**，且**必须联读** `subskills/audio-design/SKILL.md`。
4. **Step 3 · 白模视觉实现与注册**
   - 按契约编写 40–140 行纯逻辑插件（只写白模 `lv 0..6`、零 RGB 硬编码、确定性 `mulberry32`）。
   - **自索引片段备注规范（强制）**：每个顶层辅助函数与 `draw / sample / apply / decorate / audioFx` 内部的每个逻辑段上方，必须写 1 行简略锚点备注 `// @section <id> | <8-20字简略中文描述>`（如 `// @section draw:impact | 命中冲击（0.45-0.9s）：椭圆冲击波与火花`），供后续 AI 编辑精准定位与局部补丁使用。
   - 立即在对应入口注册：`texture/trait` 注册到 `sdk/assets/registry.js`；`body` 加入 `sdk/assets/bodies/index.js` 末尾数组；`element` 加入 `sdk/assets/elements/index.js` 末尾数组。
5. **Step 4 · 同步声纹实现**
   - 按 `audio-design/SKILL.md` 同步落地对应层声纹：预设笔触/主体配 `audio.material`（必要时扩展 `clip-audio.js` 的 `MATERIALS`）；动态修饰在 `trait_fx.js` 注册 `TRAIT_AUDIO_FX[id]`；元素粒子在 `element_kits.js` 注册完整声学三件套。
6. **Step 5 · 自动门禁校验（闭环卡点 1）**
   - 必须运行 `node sdk/cli/vfx.mjs validate --all`，确认输出 `"ok": true`、`"audioParityChecked": true`、`"issues": []`。
   - 若有任何报错，**必须原地修复并重跑直到清零**。
7. **Step 6 · 音画验收与交付（闭环卡点 2）**
   - **离线成品交付**：运行 `node sdk/cli/vfx.mjs render <file.vfx.json> <outDir>`，确认产出 `*_front.png`、`*_back.png`、`*_sfx.wav`、`*_meta.json` 四个文件。
   - **汇报交付物路径、校验结果与预览方式**，完成闭环。

---

## 一点五、多曲线画板任务包（`vfx-sketch-request/1`）锻造专项 SOP

当用户在 Studio 的「自定义形态画板」绘制多条带编号、分色、有方向与时间帧的曲线并导出 `.sketch-requests/<name>.json` 时：

1. **解析任务包**：读取 `name`、`fps`、`frameCount` 以及 `curves[]`（每条含 `index`、`mode`、`points`、`frameStart`、`frameEnd`、`peakFrame`、`widthPeak`、`brushId`、`note`）。
2. **严格尊重几何与时序**：
   - 将每条曲线的 `points` 作为真实空间路径与运动方向，不得凭空改写用户画出的轨迹走向；
   - 按各曲线的 `frameStart / frameEnd / peakFrame` 安排先后起势、交汇冲击与消散节奏；
   - 逐条落实每条曲线的 `note`（上下文备注），例如“蓄力聚能”“交叉裂口”“末端爆点”分别映射为对应的像素几何与遥测峰值（`impact`）。
3. **落盘注册并验收**：
   - 联读 `subskills/body-design/SKILL.md` 与 `subskills/audio-design/SKILL.md`，将锻造好的白模主体注册到 `sdk/assets/bodies/index.js`（并在 `sdk/` 与 Studio 同步）；
   - 运行 `node sdk/cli/vfx.mjs validate --all` 验证 0 异常，渲染关键帧大图肉眼核验像素质量后交付。

---

## 二、五大子 Skill 路由表（按需渐进读取；新增视觉资产必联读声纹子 Skill）

| 任务目标 | 子 Skill | 输出位置 | 不可违背的 V9 铁律 |
| :--- | :--- | :--- | :--- |
| **设计预设笔触（条带/自定义曲线表面）** | [subskills/texture-design/SKILL.md](./subskills/texture-design/SKILL.md) | `sdk/assets/textures/<id>.js` | 只输出白模层级 `0..6`；非对称外刃/内缘、流速刻槽或组织纹理、暗影锚点 `lv=1`、噪声啃蚀消散；同步配置材质声纹 |
| **设计爆发/技能白模主体**（含多曲线任务包锻造） | [subskills/body-design/SKILL.md](./subskills/body-design/SKILL.md) | `sdk/assets/bodies/index.js` | 以画布中心为原点只写 `IndexSurface` 白模层级 `1..6` + `flowXY` + `light` + 返回遥测 `{ impact, energy, headX, headY }`；空间定位与 `data.motion` 运动路径由管线接管 |
| **设计可复用动态修饰**（残影/电弧/侵蚀/冲击波等） | [subskills/trait-design/SKILL.md](./subskills/trait-design/SKILL.md) | `sdk/assets/traits/<id>.js` | 声明管线阶段 `stage: "trail"|"surface"|"deform"|"overlay"`；禁止引用具体主体/纹理 ID；残影用 Bayer+FBM 有机消散；同步在 `trait_fx.js` 注册 DSP |
| **设计纯物理元素粒子**（火/冰/雷/毒/虚空/圣辉等） | [subskills/element-design/SKILL.md](./subskills/element-design/SKILL.md) | `sdk/assets/elements/index.js` | **不隐式覆盖色板**（着色由色板独立接管）；优先基于 `edgeDist` 距离场与流向平流 FBM 打造连绵一体微粒纹理；同步 `element_kits.js` 声学三件套 |
| **设计三层程序化音频声纹** | [subskills/audio-design/SKILL.md](./subskills/audio-design/SKILL.md) | `sdk/audio/{clip-audio,trait_fx,element_kits}.js` | **新建任何视觉资产时强制联读**；遵循 180Hz 低频保护、确定性 PRNG 与遥测单一真相；必过 `vfx.mjs validate` |

---

## 三、内置可执行 SDK 与 CLI（零外部依赖 · 浏览器 ESM / Worker / Node 通用）

本 Skill 携带完整可部署框架源码 [sdk/](./sdk/)：
- **核心渲染内核**：
  - `sdk/core/index-surface.js`：7 阶白模索引场 + `tint` 分色槽 + `zone` 前后深度 + `edgeDist` 距离场 + `addDarkRim()`
  - `sdk/core/bezier.js` & `sdk/core/ribbon.js`：单/双轨贝塞尔弧长表与条带非对称断面光栅化
  - `sdk/core/custom-shape.js`：多曲线自定义形态渲染器（手绘平滑拟合 + 贝塞尔混合、错帧时序）
  - `sdk/core/projectile.js` / `sdk/core/beam.js` / `sdk/core/emitter.js`：弹道飞行拖尾、三段式激光光束与数学无缝循环状态发射器（均支持内置 `data.motion` 运动路径）
  - `sdk/core/compositor.js`：分色槽 Bayer 4×4 像素辉光合成
  - `sdk/core/pipeline.js`：统一多图层管线（支持 `custom_shape / ribbon / body / projectile / beam / emitter`、空间对称 / 融合 / 透明度 / 时间重映射 / 双相无缝循环 / 色板派生、`色板 → 元素 → 动态修饰 → 主体` 分色槽、48 槽 LRU 缓存与浏览器安全的可选并行渲染钩子）+ `renderClipFrame` / `renderClipFrames` 单帧与稀疏帧极速预览
  - `sdk/core/palette-derive.js` / `sdk/core/inspector.js` / `sdk/core/remix.js`：确定性 7 阶色板程序化派生、视觉+音频量化质量体检（S..D 等级、覆盖率、白模 0..6 直方图与告警码）与 `mulberry32` 程序化变体矩阵引擎
  - `sdk/export/`：零依赖浏览器安全多格式导出 SDK（`gif.js` 无损 GIF89a、`apng.js` 全透明 APNG/PNG、`atlas.js` 透明裁切雪碧图打包与 Aseprite / Godot 4 `.tres` / Phaser 3 / Unity / CSS `@keyframes` 清单）
  - `sdk/core/wasm-pixel.js`（`isWasmPixelReady()`）& `sdk/core/wasm-noise.js`（`getWasmNoisePng()`）：自包含便携 WASM SIMD128 像素与无缝噪声/流场加速核（零 `node:*` 导入，浏览器与 Node 通用，自动纯 JS 回退，支持 `VFX_NO_WASM=1`）
- **视觉遥测驱动音效引擎**：`sdk/audio/dsp_core.js` · `sdk/audio/element_kits.js` · `sdk/audio/trait_fx.js` · `sdk/audio/clip-audio.js` · `sdk/audio/wasm-audio.js`（`HAS_WASM_AUDIO`，WASM SIMD128 便携加速核，自动纯 JS 回退）
- **Node.js 多核并行后端**：`sdk/node/parallel.mjs`（持久化 `.unref()` `worker_threads` + `SharedArrayBuffer`/`Atomics` 门铃槽，支持 `VFX_WORKERS=0|N`，默认 `min(7, cpus - 1)` worker + 主线程；提供 `registerNodeParallelBackend`、`renderClipsParallel`、`renderPipelineBatchParallel`、`bakeClipsAudioParallel`、`renderPreviewsParallel` 等接口）
- **可执行命令行工具**：
  ```bash
  # 1. 列出框架内已注册的全部节点类型与资产（9 笔触 / 14 主体 / 13 修饰 / 11 元素 / 23 色板 / 2,600 模板，另含 6 种 MC 3D 着色器与 6 种 MC 深度后处理）
  node sdk/cli/vfx.mjs list

  # 2. 自动化架构解耦、色阶单调性、音画齐备性与全部 .vfx.json 校验
  node sdk/cli/vfx.mjs validate --all

  # 3. 离线把任意 .vfx.json 渲染为前后双层透明 PNG + 16-bit WAV + meta.json，并可选直出 GIF/APNG/五大引擎图集
  node sdk/cli/vfx.mjs render <file.vfx.json> <outDir> [--gif] [--apng] [--atlas=aseprite,godot,phaser,unity,css] [--trim]

  # 4. 质量遥测体检（默认含音频遥测）/ 程序化变体生成 / 批量目录渲染 / 色板派生与列表
  node sdk/cli/vfx.mjs inspect <file.vfx.json> [--no-audio] [--per-frame]
  node sdk/cli/vfx.mjs remix <file.vfx.json> <outDir> [--count=6] [--seed=42] [--palettes=a,b] [--elements=a,b] [--traits=a,b] [--hue-shift=<-180..180>] [--vary-symmetry] [--vary-timing] [--prefix=<p>] [--stdout]
  node sdk/cli/vfx.mjs batch <dirOrFiles> <outDir> [--palettes=...] [--elements=...] [--seeds=...] [--gif] [--apng] [--atlas=godot] [--trim] [--inspect] [--no-contact]
  node sdk/cli/vfx.mjs palette list
  node sdk/cli/vfx.mjs palette derive <baseId> [--preset=cyber_shift] [--hue=30] [--sat=1.1] [--temp=0.2] [--contrast=1.1] [--invert] [--out=derived.json] [--install]

  # 5. 一键启动内置零依赖音画预览台（http://127.0.0.1:4190/preview/viewer.html）
  node sdk/cli/vfx.mjs preview

  # 6. 导出为我的世界（NetEase/基岩）2D 翻转书粒子：垂直条带图集 + particles/*.particle.json + WAV + sound_definitions
  #    参数：--pack <RP 根> 直接部署 / --ns 命名空间 / --frame 单帧边长 / --anchor auto|head|centroid|none / --size / --fps / --material / --split
  node sdk/cli/vfx.mjs mc <file.vfx.json|目录> <outDir> [--pack <RP>] [--ns pixvfx] [--frame 64]

  # 7. 导出为我的世界（NetEase/基岩）3D 网格 + ES100/ES300 GLSL + 5-Pass 深度后处理 + Python 2.7 ModSDK 完整 RP + BP
  #    参数：--ns 命名空间 / --no-manifest 跳过生成 pack manifest.json
  node sdk/cli/vfx.mjs mc3d <file.vfx.json|目录> <outDir> [--ns pixvfx] [--no-manifest]
  ```

> 路径约定：Skill 内的 `sdk/` 是「部署到项目后」的生成副本；**在本仓库里引擎实际位于 `vfx-studio/sdk/`**，从仓库根执行时把命令里的 `sdk/` 换成 `vfx-studio/sdk/`（改完 `vfx-studio/sdk` 后运行 `npm run skill:sync` 同步副本；改完 `scripts/wasm-src/*.c` 后运行 `npm run wasm:build`；完整工程门禁运行 `npm run check`）。浏览器分发目录 `vfx-studio/sdk/{assets,audio,character,core,export,preview,schema,stage,templates}` 严禁导入 `node:*` 或未保护 `Buffer` 引用。
>
> Minecraft 目标工程验收与 2D/3D 桥接规范见 [vfx-studio/docs/minecraft-bridge.md](../../../vfx-studio/docs/minecraft-bridge.md)：2D 翻转书按网易 / 基岩版实机工程规范校准（`max_frame` 取帧总数、贴图为垂直条带、材质 `particles_alpha`），3D 链路支持 `mc_shader` / `mc_postfx` 节点与完整 RP + BP 静态校验导出。

---

## 三点五、Agent 集成入口（MCP / Code Mode / CLI）

优先使用下列入口，不要手搓 `compile → renderClip → bakeClipAudio` 管道。

1. **MCP（tool-call agent）**：`node vfx-studio/agent/mcp.mjs`（stdio；仓库根 `.mcp.json` 已注册 `vfx-studio`）。
   - 工具（16 项）：`vfx_catalog` / `vfx_validate` / `vfx_create` / `vfx_render` / `vfx_export_mc3d` / `vfx_preview` / `vfx_inspect` / `vfx_remix` / `vfx_batch` / `vfx_derive_palette` / `vfx_check_asset` / `vfx_install_asset` / `vfx_install_palette` / `vfx_generate` / `vfx_job` / `vfx_run`
   - 资源：`vfx://skill`、5 个子 Skill、`vfx://schema/vfx-file`、`vfx://docs/postfx`、`vfx://docs/minecraft-bridge`、`vfx://agent-api`、`vfx://agents`
   - 标准闭环：`vfx_catalog → vfx_create → vfx_validate → vfx_inspect / vfx_preview（体检+看图验收）→ vfx_render`
2. **Code Mode（可执行代码的 agent）**：
   ```js
   import * as vfx from "./vfx-studio/agent/api.mjs";
   // 或通过 package.json exports：import * as vfx from "anormal-vfx-pix/agent";
   const { file } = vfx.createFile({ preset: "impact", name: "雷霆坠击" });
   const shot = vfx.renderPreviewFile(file);
   const out = vfx.renderFile(file, { outDir: "out/thunder" });
   ```
   API 参考：`vfx-studio/agent/README.md`。
3. **CLI（shell agent）**：
   ```bash
   node vfx-studio/sdk/cli/vfx.mjs create impact out/thunder.vfx.json --name="雷霆坠击"
   node vfx-studio/sdk/cli/vfx.mjs check body assets/thunder.js
   node vfx-studio/sdk/cli/vfx.mjs generate body "紫黑空间裂隙爆发" --mode=fast --out=assets/rift.js
   node vfx-studio/sdk/cli/vfx.mjs generate palette "赤金余烬" --out=palette.json
   node vfx-studio/sdk/cli/vfx.mjs palette install palette.json
   node vfx-studio/sdk/cli/vfx.mjs mcp
   ```

Skill 内 `sdk/` 是生成副本；改仓库根 `vfx-studio/sdk` 后运行 `npm run skill:sync`。

---

## 四、V9 高质感像素硬门禁（反廉价、反呆板）

1. **禁止自写 HTML 预览页**：模型只产出纯净的 `sdk/assets/` 资产插件、声纹代码或 `.vfx.json`，验收统一使用 Studio 或 `vfx.mjs render / preview`。
2. **白模索引化 + 着色权归属色板**：所有形态、修饰与元素一律只写 `lv ∈ [1..6]`，未接色板即为高对比白模；接入任意内置或自定义 7 阶色板 0ms 换色。
3. **暗影锚点 + 严控白芯占比**：边缘须有 `lv=1` 暗收边或 `surf.addDarkRim(3)` 衬托轮廓；`lv=6` 炽热白芯严格控制在前沿刃口与命中点（约 `8%–15%`），杜绝过曝白块。
4. **连绵质感优先于散碎小点**：元素附着与动态修饰优先基于 `surf.edgeDist` 距离场 + 流向平流 FBM 雕刻连贯像素造型，避免孤立 1px 火柴棍或廉价圆泡泡。
5. **音画单一遥测真相**：禁止为视觉与音效维护两套手写时间表；音效由 `pipeline.js` 逐帧 `telemetry` 实时烘焙驱动。
