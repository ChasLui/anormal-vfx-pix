---
name: element-design
description: V9 元素原子设计子 Skill。用于设计带有亮度单调 7 阶参考色带、连续物理参数、连绵微观伴生粒子与独立声学材质包的原子元素（内置 11 种元素，着色权归属色板与 palette-derive 派生引擎）。
---

# 元素原子设计规范（Element Design · V9）

> 内置 11 种元素粒子：`fire`（火）、`ice`（冰）、`thunder`（雷）、`venom`（毒）、`void`（虚空）、`holy`（圣辉）、`wind`（风）、`water`（水）、`earth`（土）、`blood`（血）、`arcane`（奥术）。
> 新增前请运行 `node sdk/cli/vfx.mjs list` 核对现有 ID，**严禁复用已有元素 ID**。

## 1. 资产接口契约（写入 `sdk/assets/elements/index.js` 并加入末尾 `export default [...]` 数组）

```js
// @section solar_mist_element | 日岚元素粒子与连续物理参数定义
export const solarMistElement = {
  id: "solar_mist",
  type: "element",
  name: "日岚",
  audioKit: "solar_mist", // 对应 sdk/audio/element_kits.js 中的独立声学包
  description: "晨金辉雾 · 轻盈上扬 · 尘光细丝与棱镜碎闪微粒",
  palette: ["#1a1106", "#3d270c", "#6e4716", "#b37b24", "#e8b94f", "#fae39e", "#fffbe8"],
  motion: {
    rise: -0.65,       // 垂直漂移偏置 (<0 上升, >0 下坠, 0 凝滞)
    jitter: 1.4,       // 横向湍流抖动幅度
    breakup: 0.42,     // 拖尾碎裂速率 (0.1..0.8)
    hollowCore: false  // 是否启用空洞暗核+亮缘反差（如虚空元素）
  },
  decorate(surf, pts, ctx) {
    // 仅在边界热点 pts / surf.edgeDist 环带上生成元素专属微观像素粒子 + 局部 addLight()
  }
};
```

## 2. 5 条硬标准（V9 纯物理微粒契约）

1. **着色权 100% 归属色板，元素只负责物理微粒与声纹**：管线不再使用元素的 `palette` 隐式覆盖主体颜色（元素节点在画布上可接收上游 `色板` 独立分色，未接色板则继承主体色板）。`palette` 字段保留用于 Rec.709 亮度单调性校验与内置色板提取；需要基于现有 23 套色板快速衍生配色变体时，优先使用 `sdk/core/palette-derive.js`（支持色相/饱和度/色温/对比度/明度/反相与 6 套预设，自动保障 Rec.709 亮度单调递增）或 CLI `vfx.mjs palette derive`，无需仅为换色新建重复元素。
2. **连绵像素质感，拒绝廉价散点**：`decorate(surf, pts, ctx)` 应优先结合 `surf.edgeDist`（管线已预先 `computeFields(10)`）与顺流向平流 FBM 湍流场，或具备鲜明物理辨识度的微粒造型（如连绵流火外衣、菱形冰刺、折线电弧、下滴毒珠、空洞暗核、十字圣辉、旋风气丝、浪沫飞珠、碎岩棱块、血滴牵丝、奥术符尘），外溢火焰/微粒使用 `putBehind` 避免抢夺主体锋刃高光。
3. **零枚举依赖**：禁止要求特性层写 `if (el.id === ...)`；一切物理差异必须通过 `motion` 数值参数与 `decorate()` 表达，且确定性随机只允许使用 `mulberry32` / `hash2` / `ctx.rng`（严禁 `Math.random()`）。
4. **声学包零主体耦合（强制联读）**：必须联读 [../audio-design/SKILL.md](../audio-design/SKILL.md) 在 `sdk/audio/element_kits.js` 中以相同 `audioKit` 实现 `colorAudio` + 高通 `>320Hz` 无缝底噪 `loop` + 3 个 `0.25–0.35s` 瞬态 `hits`。
5. **代码片段锚点备注**：每个顶层辅助函数与 `decorate()` 内各物理微粒块（如边缘平流 / 飞溅火星 / 残留余烬）上方加 1 行 `// @section <id> | <8-20字中文描述>`，便于后续 AI 局部编辑定位。

## 3. 交付验收门禁

```bash
# 1. 校验元素色阶单调性、element_kits.js 声纹齐备性与全模板（须 ok: true, audioParityChecked: true, issues: []）
node sdk/cli/vfx.mjs validate --all

# 2. 对挂载新元素的 .vfx.json 执行视觉+音频质量遥测体检
node sdk/cli/vfx.mjs inspect <file.vfx.json> --per-frame
```
