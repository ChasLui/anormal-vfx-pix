---
name: craft-pixel-vfx-audio
description: V9 子 Skill（AAA 级三层程序化音频声纹设计）—— 新建或修改任何白模纹理、爆发主体、动态修饰或元素原子时强制联读。涵盖 7 种物理材质、13 种 Trait DSP、11 套元素声学三件套、全形态遥测合成、WASM SIMD128 音频核一致性与零依赖 Stereo Float32 DSP 落地，彻底杜绝“白噪声+万能底鼓”。
---

# 子 Skill：AAA 级三层程序化音频声纹设计（Audio Design · V9）

> **强制联读规则**：只要新增或修改了**预设笔触（Texture）**、**爆发主体（Body）**、**动态修饰（Trait）**或**元素原子（Element）**，必须先完成下面的 **5 步音色设计思维链条**，再落地对应的零依赖 Stereo Float32 DSP 代码，并通过 `node sdk/cli/vfx.mjs validate --all` 与 `node sdk/cli/vfx.mjs inspect`。

---

## 一、写码前必跑：AAA 音色设计 5 步思维链条（CoT）

在写任何一行音频代码前，必须在思考过程或文件顶部注释里逐项回答这 5 个问题：

### Step 1 · 物理发声体解码（是什么在发声？）
先忘掉“白噪声”和“低音炮”，回到物理本质：
- **高速金属斩击（`steel`）** = 空气双共振峰高速切风 + 极短高脆刃口咬合（14–16ms）+ 钢片非谐波模态泛音（`[1, 2.38, 3.89, 5.42]`）
- **水墨 / 气浪 / 风水（`air`）** = 布朗/粉噪混合的柔润低中频风压扫频 + 轻柔气震，**绝不要刺耳高频与金属泛音**
- **高压电弧 / 射线（`arc`）** = 极速下行击穿啁啾（`5800→800Hz`）+ 稀疏非线性鞭打微爆，**绝不要臃肿底鼓**
- **火焰热浪（`flame`）** = 布朗噪低频热浪翻涌 + 暖压膨起点火感 + 稀疏带通木炭脆爆
- **冰晶 / 玻璃 / 圣辉碎裂（`glass`）** = 极短脆断瞬态 + 4–5 组错开时间与声像的非谐波高频玻璃泛音簇
- **黑洞引力 / 重土 / 虚空（`gravity`）** = 双耳极低频差拍脉冲 + 坍缩前 24ms 真空抽吸静音 + 深渊重压内爆
- **核爆 / 陨星 / 重炮（`blast`）** = 爆发前 **28ms 绝对抽真空静默（制造极大反差）** → 大气冲击裂声 → 胸腔重击 + 滚雷余韵

### Step 2 · 五段式时间声学解剖
任何高质量游戏音效都由 5 个清晰阶段构成，而不是“一团糊在一起的噪音”：
1. **Pre-transient（前导/抽吸）**：蓄力、起手扫频，或在巨型爆发前用 `duckRegion` 切出 `20–30ms` 真空静默，让下一毫秒的冲击听感翻倍。
2. **Transient（瞬态咬合 · 5–20ms）**：决定材质第一印象的黄金窗口（锐利/脆断/闷厚/电击）。
3. **Body Weight（质量体量）**：**按质量分配低频**——重剑/核爆/黑洞给厚重低频；水墨/电弧/冰晶严禁硬塞低音炮。
4. **Modal / Formant Signature（材质共振）**：用粉噪/布朗噪双共振峰扫频 + 非谐波模态正弦簇塑造真实物体质感。
5. **Tail & Space（余韵与空间）**：用极轻的立体声早期反射与自然包络衰减收尾，绝不生硬截断。

### Step 3 · 频段槽位分配（多特效叠加不打架铁律）
| 频段 | 专属归属 | 严禁越界规则 |
| :--- | :--- | :--- |
| **`< 180 Hz`** | 仅限重质量主体（`blast / gravity / flame / 重击`） | 特性处理器仅作用于 `midL/midR (>180Hz)`；元素底噪必须高通 `>320Hz` |
| **`180 Hz – 1.2 kHz`** | 空气体量、风压扫频、火焰温暖感 | 必须用**粉噪（Pink）或布朗噪（Brown）**，严禁原始白噪声直出 |
| **`1.2 kHz – 6 kHz`** | 材质辨识度主战场（刀锋、电弧、碎晶、火星） | 用双共振峰或模态泛音塑形，避免宽带刺耳尖啸 |
| **`> 6 kHz`** | 极少量空气光泽与冰晶泛音 | 严格控制电平，禁止 8kHz 以上持续沙沙声 |

### Step 4 · 归属到 V9 三层解耦架构与全形态遥测合成
| 视觉资产类型 | 对应声学层 | 修改文件 | V9 内置资产与核心契约 |
| :--- | :--- | :--- | :--- |
| **笔触 / 爆发主体 / 弹道 / 射线 / 发射器 / 自定义形态** | **Tier 1 · 物理材质干声** | `sdk/audio/clip-audio.js` (`MATERIALS`、`resolveLayerMaterial`、`fireMaterialImpact`) | 内置 **7 种物理材质**：`steel`、`air`、`arc`、`flame`、`glass`、`gravity`、`blast`。`body` 读 `body.audio.material` + `telemetry.{energy, impact}`；`ribbon/curve` 读 `texture.audio.material` + `head` 前进速度；`beam` 默认 `arc`（或绑定笔触材质）+ 能量包络；`emitter` 与 `projectile` 优先绑定笔触材质，否则按 `materialIdForElement(elementId, "air")` 映射并由遥测能量驱动；`custom_shape` 优先绑定笔触材质，否则按 `materialIdForElement(elementId, "steel")` 映射并按曲线推进/能量遥测驱动。 |
| **动态修饰（Trait）** | **Tier 2 · 可复用 DSP 处理器** | `sdk/audio/trait_fx.js` (`TRAIT_AUDIO_FX[id]`) | 内置 **13 种 Trait 声纹**（`afterimage / edge_crackle / fbm_erosion / glitch_tear / impact_frame / cross_flare / shock_rings / chromatic_split / speed_lines / gravity_pull / pixel_dither / heat_shimmer / runic_orbit`）。`kind: "insert"` 原地改 `coreL/coreR`；`kind: "send"` 返回 `{ L, R, gain }`；必须支持 `ctx.elemKit` 染色。 |
| **元素原子（Element）** | **Tier 3 · 元素声学三件套** | `sdk/audio/element_kits.js` (`getElementKit(id)`) | 内置 **11 套元素声学包**（`fire / ice / thunder / venom / void / holy / wind / water / earth / blood / arcane`）。包含 `colorAudio(L, R, intensity)` 频谱染色 + `loopL/R` 高通 `>320Hz` 无缝底噪 + `hits[0..2]` 瞬态微粒（`0.25–0.35s`）。 |

### Step 5 · 反廉价自检（Good vs Bad）
| 严禁的廉价写法（Bad） | 专业游戏音效写法（Good） |
| :--- | :--- |
| 所有技能峰值全砸同一套 `addChestKick + addSubCannon` | 按材质写专属 `impactStyle`（电弧用电击啁啾、冰晶用多声部碎裂泛音、水墨用柔润闷震） |
| 原始 `rng()*2-1` 白噪声过单阶带通（像吹话筒沙沙声） | Paul Kellet 粉噪 / 布朗噪 + 双共振峰扫频 + 立体声早期反射 |
| 手写“第 0.4 秒放重击”（改动画就音画错位） | 100% 由 `render.telemetry` 驱动（`ribbon/curve/custom_shape` 读 `head/length/energy`，`body/beam/projectile/emitter` 读 `energy/impact`） |
| 使用 `Math.random()` 或引入外部音频文件 | 100% 确定性 `mulberry32(seed)` 纯 Float32Array 合成 |
| 仅改 WASM 或破坏纯 JS 回退一致性 | 保持 `sdk/audio/wasm-audio.js`（`HAS_WASM_AUDIO`）与纯 JS 路径结果一致，`VFX_NO_WASM=1` 下同样通过全部门禁 |

---

## 二、标准代码契约与 WASM SIMD128 一致性速查

### 1. Tier 1 · 新增材质声纹（`sdk/audio/clip-audio.js`）
```js
// 在 MATERIALS 中新增独立材质，并在 fireMaterialImpact() 中补齐对应 impactStyle
obsidian: {
  name: "黑曜重石", fLo: 130, fHi: 920, f2Lo: 380, f2Hi: 1500, q: 1.8, gain: 0.74,
  noiseMix: "brown", ringHz: 390, ratios: [1, 1.62, 2.48], impactStyle: "obsidian"
}
```
> 资产侧只需写 `audio: { material: "obsidian" }`；所有能量、峰值与左右声像由 `render.telemetry` 自动驱动。

### 2. Tier 2 · 特性 DSP 处理器（`sdk/audio/trait_fx.js`）
```js
my_trait: {
  kind: "send", // "insert" 原地修改 coreL/coreR（无返回值）；"send" 返回 { L, R, gain }
  audioTag: "简短中文声学描述",
  apply(ctx) {
    const { midL, midR, coreL, coreR, meta, elemKit, params } = ctx;
    // 1. 复用视觉特性滑块 params（如 strength / ghosts / decay）
    // 2. 若产生湿声且 elemKit 存在，调用 elemKit.colorAudio(outL, outR, 0.85)
    // 3. 严禁引用任何 bodyId / textureId；随机性只用 mulberry32(meta.seed + ...)
    // 4. kind === "send" 必须 return { L: outL, R: outR, gain: 0.55 }
  }
}
```

### 3. Tier 3 · 元素声学包（`sdk/audio/element_kits.js`）
在 `KIT_BUILDERS` 中注册新元素，必须返回 `{ id, audioTag, pitchDrift, loopL, loopR, hits, colorAudio(L, R, intensity) }`，且 `loopL/R` 必须经过 `makeSeamlessLoop` 与 `biquadStereo(..., "highpass", 320, 0.7)`。

### 4. 可用 `dsp_core.js` 原语与 WASM SIMD128 加速核
- **缓冲与包络**：`SR (44100)`、`createStereo(sec)`、`cloneStereo(buf)`、`extractEnvelope`、`sampleEnvelope`、`duckRegion`
- **滤波与分频**：`biquadStereo`、`combStereo`、`crossoverSplit(L, R, 180)`
- **物理原语**：`addChestKick`、`addSubCannon`、`addSweptWhoosh`、`addTransientCrack`、`mixStamp`、`fbm1`、`mulberry32`
- **母带防削波**：`masterLimit(L, R, 0.92)`
- **便携 WASM SIMD128 核（`sdk/audio/wasm-audio.js`）**：自包含零 `node:*` 导入（导出 `HAS_WASM_AUDIO`），由 `scripts/wasm-src/audio.c` 经 `npm run wasm:build` 编译；浏览器与 Node 自动启用并在不支持环境或 `VFX_NO_WASM=1` 时无缝回退纯 JS。改动底层共享 DSP 内核后须在 `VFX_NO_WASM=0` 与 `VFX_NO_WASM=1` 双模式下对比验证。

---

## 三、交付验收门禁

1. 运行 `node sdk/cli/vfx.mjs validate --all`，必须确认 `"ok": true, "audioParityChecked": true, "issues": []`（覆盖全部 7 种材质、13 种 Trait、11 套元素与 26 套模板）。
2. 运行 `node sdk/cli/vfx.mjs inspect <file.vfx.json> --per-frame`（音频遥测默认开启），核验峰值电平余量、音画同步度与告警码列表无音频削波/静音异常；需要对比纯 JS 回退时附加 `VFX_NO_WASM=1`。
3. 使用 `node sdk/cli/vfx.mjs preview` 打开内置预览器，切换「原始干声 / 合成音」实听确认：无削波爆音、无白噪刺耳沙沙声、与画面峰值帧严丝合缝。
4. **代码片段锚点备注**：编写自定义 `audioFx(L, R, ctx)` 或修改音频内核函数时，每个顶层函数与独立声部（蓄力扫频 / 命中瞬态 / 模态泛音 / 空间尾韵）上方加 1 行 `// @section audio:<id> | <8-20字中文描述>`，便于 AI 编辑精准定位调整单段音效。
