---
name: body-design
description: V9 子 Skill（白模爆发/技能主体设计）—— 锻造可脱离角色或挂接在任意命中坐标播放的白模程序化像素主体（内置 14 套主体，分布在 bodies/{index,flagships,extra}.js），只写 IndexSurface 7 阶白模与速度场，配合管线对称/融合/时间/无缝循环倍增器，零颜色/特性/元素耦合。
---

# 子 Skill：白模爆发 / 技能主体设计（Body Design · V9）

> **职责边界**：你只负责技能的**物理几何形态、时空演化、7 阶白模明度层级、2D 速度场与遥测**。严禁硬编码任何 RGB 颜色，严禁把残影/电弧/侵蚀/冲击帧等特性逻辑写进主体，严禁耦合火/雷/冰等具体元素。
>
> **内置 14 套主体分布**：
> - `sdk/assets/bodies/index.js`（基础主体 + 统一聚合导出 `export default [...]`）：`dimensional_slash`（次元斩击）、`black_hole`（黑洞奇点）、`nuclear_plume`（核爆蘑菇云）、`hit_burst`（十字受击爆发）
> - `sdk/assets/bodies/flagships.js`（Boss 级旗舰主体）：`heavenly_thunder_dragon`（九霄雷龙降世）、`celestial_sword_array`（太虚万剑归宗）、`dragon_flame_cleave`（赤莲龙炎破）、`dragon_flame_cleave_pro`（赤莲龙炎破·狱炎阵）、`singularity_eclipse`（终焉奇点·天蚀崩界）
> - `sdk/assets/bodies/extra.js`（扩展元素/场景主体）：`meteor_strike`（陨星坠击）、`ice_shatter`（寒晶碎裂）、`magic_circle`（奥术法阵）、`tornado_vortex`（龙卷风暴）、`holy_pillar`（圣裁天柱）

---

## 一、标准插件契约（写入 `sdk/assets/bodies/{index,flagships,extra}.js` 并在 `bodies/index.js` 末尾 `export default [...]` 聚合导出）

```js
// @section my_body | 自定义白模主体定义与遥测输出
export const myBody = {
  id: "my_burst_body",
  type: "body",
  name: "中文主体名",
  archetype: "impact",          // "detached"（离体大招/场域） | "impact"（命中受击）
  durationSec: 0.6,
  description: "一句话概括起势、爆发峰值与消散形态",
  audio: { material: "steel" }, // "steel" | "air" | "arc" | "flame" | "glass" | "gravity" | "blast"
  draw(surf, t) {
    // t ∈ [0, durationSec]；所有几何以画布中心 (surf.w * 0.5, surf.h * 0.5) 为基准绘制
    // 外层管线自动接管 offsetX/offsetY/scale、data.motion 路径、对称/融合/时间重映射/无缝循环
    // 返回标准遥测：{ impact, energy, headX, headY, maxWidth }
  }
};
```

---

## 二、高质感白模绘制铁律

1. **以中心为基准绘制（空间、运动与管线倍增器解耦）**：
   - 主体内部始终以 `(cx, cy) = (w * 0.5, h * 0.5)` 为原点绘制；落点偏移 `(offsetX, offsetY)`、缩放 `scale`、触发起始帧 `frameStart` 与内置运动曲线 `data.motion`（沿 4 点贝塞尔路径平滑位移）统一交由 `sdk/core/pipeline.js` 处理。
   - **善用 V9 管线倍增器与 `IndexSurface.applySymmetry()`**：图层配置原生支持 `transform: { mirrorX, mirrorY, radialSymmetry }`（由 `surf.applySymmetry(opts)` 执行 2..16 折水平/垂直/径向对称）、`blend`（`over | max | add | subtract | mask`）、`opacity`、`timeOffset` / `timeScale`、`seamlessLoop`（双相无缝循环）与 `paletteTransform`。主体只需专注画好非对称/单扇区核心几何，无需把通用镜像或双相循环硬编码进 `draw()`（仅当主体本身依赖局部内部对称结构时可显式调用 `surf.applySymmetry(...)`）。
2. **必须用足 7 阶明度与暗影锚点**：
   - `lv = 1`：外轮廓暗影收边或核心暗核（可用 `surf.addDarkRim(3)` 自动补暗边），避免贴在亮背景上发灰糊成一团。
   - `lv = 2..4`：主体体积、翻卷烟雾、裂隙主体与冲击波环。
   - `lv = 5..6`：仅限爆发核心、斩击刃口与高速尖端（`lv = 6` 占比控制在 `8%–15%`）。
3. **写实速度场 `flowXY` 与光源 `light`**：
   - 径向爆发写入向外速度向量 `(cos θ * v, sin θ * v)`，旋涡/黑洞写入切向+向心速度向量，供下游 `afterimage` / `edge_crackle` / `fbm_erosion` / `gravity_pull` 自动顺流演化。
   - 高能区通过 `surf.addLight(x, y, radius, intensity)`（4 参数，如 `surf.addLight(cx, cy, 6, 0.45)`）注入局部辉光，由 `compositor.js` 自动转为分色槽 Bayer 4×4 像素辉光（零模糊脏边）。
4. **首尾帧干净透明 + 准确遥测 + 确定性随机**：
   - `t ≈ 0` 起势干净、`t ≥ durationSec` 彻底消散无残像素；严禁 `Math.random()`，统一用 `mulberry32` / `hash2`。
   - 必须返回 `{ impact: 0..1, energy: 0..1, headX, headY, maxWidth }` 驱动三层音效引擎自动对齐重击峰值与声像定位。
5. **代码片段锚点备注（强制）**：每个顶层辅助函数及 `draw(surf, t)` 内各视觉阶段上方加 1 行 `// @section <id> | <8-20字中文描述>`（如 `// @section helper:drawArray | 底部旋转法阵（椭圆与符文）`、`// @section draw:strike | 爆发斩落（0.15-0.55s）`），便于 AI 编辑精准定位局部修改。

---

## 三、同步声纹与交付验收门禁

新增或修改主体时，必须联读 [../audio-design/SKILL.md](../audio-design/SKILL.md)，确保 `audio.material` 指向贴合物理质感的材质声纹（必要时在 `sdk/audio/clip-audio.js` 的 `MATERIALS` 中新增材质，或补充 `audioFx(L, R, ctx)`），然后运行全量门禁与质量遥测体检：

```bash
# 1. 校验资产解耦、材质声纹一致性与全部 26 套内置模板（须 ok: true, audioParityChecked: true, issues: []）
node sdk/cli/vfx.mjs validate --all

# 2. 对包含新主体的 .vfx.json 执行像素白模层级 0..6 分布与音频遥测体检
node sdk/cli/vfx.mjs inspect <file.vfx.json> --per-frame
```
