---
name: trait-design
description: V9 阶段化可复用动态修饰设计子 Skill。用于设计零主体/零纹理耦合的视觉+声学动态修饰（内置 13 种 Trait，覆盖 trail/surface/deform/overlay 四阶段与 trait_fx.js DSP 声纹）。
---

# 可复用阶段特性设计规范（Trait Design · V9）

> **内置 13 种动态修饰（按管线阶段归类）**：
> - `trail`（残影/拖尾）：`afterimage`（残影）、`gravity_pull`（星尘吸入）
> - `surface`（表面附着/侵蚀）：`edge_crackle`（轮廓电弧）、`fbm_erosion`（边缘侵蚀）、`pixel_dither`（像素抖动）
> - `deform`（形变/折射）：`glitch_tear`（故障撕裂）、`heat_shimmer`（热浪折射）
> - `overlay`（前景冲击/光效）：`impact_frame`（冲击帧）、`cross_flare`（星芒）、`shock_rings`（冲击波纹）、`chromatic_split`（色散裂边）、`speed_lines`（动势速度线）、`runic_orbit`（符文环轨）
>
> 新增前请运行 `node sdk/cli/vfx.mjs list` 核对现有 ID，避免重复设计。

## 1. 资产接口契约（`sdk/assets/traits/<id>.js`，并在 `sdk/assets/registry.js` 的 `BUILTIN.trait` 注册）

```js
// @section my_trait | 自定义动态修饰插件定义
export default {
  id: "my_trait",
  type: "trait",
  stage: "trail", // 必填管线阶段: "trail" | "surface" | "deform" | "overlay"
  name: "中文名",
  description: "一句话说明视觉机制与接入元素后的变化",
  params: {
    strength: { label: "强度", min: 0.2, max: 1.5, step: 0.1, value: 1.0 }
  },
  apply(surf, ctx, p) {
    // 只读 surf (level, tint, zone, edgePoints, hotPoints, edgeDist, flowX, flowY)
    // 与 ctx (frame, life, impact, seed, tele, element, state, rng)
    // 写入像素时仅写语义层级 lv ∈ [1..6]（颜色由 surf.activeTint 自动解析）
  }
};
```

## 2. 7 条不可违背的高质感与解耦红线

1. **零 ID 耦合**：源码中严禁出现任何主体 ID、纹理 ID 或具体元素名（禁止 `if (el.id === "fire")`）；必须读取元素的连续物理参数 `el.motion.{ rise, jitter, breakup, hollowCore }` 并调用 `el.decorate(surf, pts, ctx)`，且确定性随机只允许使用 `ctx.rng` / `mulberry32` / `hash2`（严禁 `Math.random()`）。
2. **禁止浮空实心色块（残影类铁律）**：`trail` 阶段特性必须结合 `BAYER4` 4×4 抖动矩阵与 `fbm2` 噪波做渐进碎裂与冷却降温（`lv 5 → 4 → 3 → 2 → 1`），并跳过本体 `lv < 2` 的暗描边，避免在主体旁堆出僵硬色块。
3. **纯特效像素作用域**：所有读写必须局限在特效像素或其紧邻边界环带内，严禁全画布刷白、全画布横条或画布死边裁切框。
4. **声明式阶段分层**：严格归类 `trail`（残影/拖尾）→ `surface`（爬电/边缘侵蚀/抖动）→ `deform`（故障撕裂/热浪折射）→ `overlay`（冲击帧/星芒/冲击波/色散/速度线/符文环轨），保证多特性任意组合顺序稳定。
5. **多实例状态隔离**：有状态特性（历史帧缓冲、波纹粒子池）必须全部存在 `ctx.state` 下，禁止使用模块级全局变量。
6. **同步配套 DSP 声学处理器（强制）**：必须联读 [../audio-design/SKILL.md](../audio-design/SKILL.md)，在 `sdk/audio/trait_fx.js` 中以相同 `id` 注册 `insert` 或 `send` DSP 处理器，支持 `ctx.elemKit` 染色并遵循 180Hz 低频保护。
7. **代码片段锚点备注**：每个顶层辅助函数与 `apply()` 内各阶段块上方加 1 行 `// @section <id> | <8-20字中文描述>`，便于后续 AI 局部编辑定位。

## 3. 交付验收门禁

```bash
# 1. 校验 Trait 解耦、trait_fx.js 声纹齐备性与全部内置模板（须 ok: true, audioParityChecked: true, issues: []）
node sdk/cli/vfx.mjs validate --all

# 2. 对挂载新 Trait 的 .vfx.json 执行视觉+音频质量遥测体检
node sdk/cli/vfx.mjs inspect <file.vfx.json> --per-frame
```
