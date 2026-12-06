/**
 * Deterministic 2D Pixel VFX Template Recipe Engine (2,178 curated procedural specs).
 * Combined with the 22 curated legacy 2D templates, yields exactly 2,200 2D templates (100x).
 * Browser-safe pure ESM: zero node:* imports, zero Buffer, zero Math.random().
 */

const TEMPLATE_TIMESTAMP = "2026-12-06T00:00:00.000Z";

// @section fnv1a_seed | 使用确定性 FNV-1a 哈希从模板标识生成非零整型种子
export function fnv1aSeed(str, salt = 0) {
  let h = (0x811c9dc5 ^ (salt * 0x9e3779b1)) >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const v = (h >>> 0) % 99991;
  return v > 0 ? v : 137;
}

// @section shared_themes | 定义 12 套正交元素与视觉主题配置（供 2D 与 MC 3D 复用）
export const THEMES = Object.freeze([
  {
    key: "fire", zh: "赤焰", zhAlt: "炽炎", en: "Fire", elementTag: "fire", elementAsset: "fire",
    palettes: ["elem_fire", "solar_flare", "crimson"],
    brushes: ["flame_ribbon", "crescent_blade", "thorn_vine"],
    derives: [null, { preset: "shift_warm" }, { preset: "golden_hour" }],
    scene: "dungeon", mcEnv: "dusk_ruins",
    apexBody: "dragon_flame_cleave", apexBodyPro: "dragon_flame_cleave_pro",
    tags: ["fire", "flame", "火焰", "烈焰"]
  },
  {
    key: "ice", zh: "寒霜", zhAlt: "玄冰", en: "Ice", elementTag: "ice", elementAsset: "ice",
    palettes: ["elem_ice", "azure", "ghost_teal"],
    brushes: ["crescent_blade", "wind_vortex", "water_wave"],
    derives: [null, { preset: "shift_cool" }, { preset: "high_contrast" }],
    scene: "plains", mcEnv: "day_plains",
    apexBody: "ice_shatter", apexBodyPro: "dimensional_slash",
    tags: ["ice", "frost", "寒冰", "冰霜"]
  },
  {
    key: "lightning", zh: "雷霆", zhAlt: "紫电", en: "Lightning", elementTag: "lightning", elementAsset: "thunder",
    palettes: ["elem_thunder", "cyber_neon", "azure"],
    brushes: ["crescent_blade", "rune_ribbon", "arc_lightning"],
    derives: [null, { preset: "high_contrast" }, { preset: "cyber_shift" }],
    scene: "dark", mcEnv: "night_arena",
    apexBody: "heavenly_thunder_dragon", apexBodyPro: "dimensional_slash",
    tags: ["lightning", "thunder", "雷电", "电弧"]
  },
  {
    key: "dark", zh: "虚空", zhAlt: "幽渊", en: "Void", elementTag: "dark", elementAsset: "void",
    palettes: ["elem_void", "amethyst", "obsidian_gold"],
    brushes: ["ink_brush", "thorn_vine", "rune_ribbon"],
    derives: [null, { preset: "shift_cool" }, { preset: "high_contrast" }],
    scene: "dark", mcEnv: "night_arena",
    apexBody: "singularity_eclipse", apexBodyPro: "black_hole",
    tags: ["dark", "void", "shadow", "虚空", "暗影"]
  },
  {
    key: "holy", zh: "圣辉", zhAlt: "耀金", en: "Holy", elementTag: "holy", elementAsset: "holy",
    palettes: ["elem_holy", "aurum", "obsidian_gold"],
    brushes: ["rune_ribbon", "crescent_blade", "wind_vortex"],
    derives: [null, { preset: "golden_hour" }, { preset: "high_contrast" }],
    scene: "cathedral", mcEnv: "day_plains",
    apexBody: "holy_pillar", apexBodyPro: "celestial_sword_array",
    tags: ["holy", "light", "divine", "圣光", "神圣"]
  },
  {
    key: "poison", zh: "剧毒", zhAlt: "蚀碧", en: "Poison", elementTag: "poison", elementAsset: "venom",
    palettes: ["elem_venom", "jade", "ghost_teal"],
    brushes: ["thorn_vine", "water_wave", "ink_brush"],
    derives: [null, { preset: "shift_cool" }, { preset: "cyber_shift" }],
    scene: "dungeon", mcEnv: "dusk_ruins",
    apexBody: "nuclear_plume", apexBodyPro: "tornado_vortex",
    tags: ["poison", "venom", "toxic", "剧毒", "腐蚀"]
  },
  {
    key: "wind", zh: "疾风", zhAlt: "青岚", en: "Wind", elementTag: "wind", elementAsset: "wind",
    palettes: ["elem_wind", "jade", "ghost_teal"],
    brushes: ["wind_vortex", "crescent_blade", "ink_brush"],
    derives: [null, { preset: "shift_cool" }, { preset: "shift_warm" }],
    scene: "plains", mcEnv: "day_plains",
    apexBody: "tornado_vortex", apexBodyPro: "dimensional_slash",
    tags: ["wind", "gale", "tempest", "疾风", "风暴"]
  },
  {
    key: "water", zh: "沧澜", zhAlt: "潮汐", en: "Water", elementTag: "water", elementAsset: "water",
    palettes: ["elem_water", "azure", "ghost_teal"],
    brushes: ["water_wave", "wind_vortex", "shard_edge"],
    derives: [null, { preset: "shift_cool" }, { preset: "high_contrast" }],
    scene: "plains", mcEnv: "day_plains",
    apexBody: "tornado_vortex", apexBodyPro: "holy_pillar",
    tags: ["water", "tide", "aqua", "水流", "浪潮"]
  },
  {
    key: "earth", zh: "玄岩", zhAlt: "裂土", en: "Earth", elementTag: "earth", elementAsset: "earth",
    palettes: ["elem_earth", "aurum", "obsidian_gold"],
    brushes: ["ink_brush", "thorn_vine", "shard_edge"],
    derives: [null, { preset: "shift_warm" }, { preset: "golden_hour" }],
    scene: "plains", mcEnv: "dusk_ruins",
    apexBody: "meteor_strike", apexBodyPro: "nuclear_plume",
    tags: ["earth", "stone", "quake", "大地", "岩石"]
  },
  {
    key: "blood", zh: "猩红", zhAlt: "血煞", en: "Blood", elementTag: "blood", elementAsset: "blood",
    palettes: ["elem_blood", "crimson", "sakura"],
    brushes: ["thorn_vine", "flame_ribbon", "crescent_blade"],
    derives: [null, { preset: "high_contrast" }, { preset: "shift_warm" }],
    scene: "dungeon", mcEnv: "dark_lab",
    apexBody: "dragon_flame_cleave", apexBodyPro: "singularity_eclipse",
    tags: ["blood", "crimson", "血煞", "猩红"]
  },
  {
    key: "arcane", zh: "奥术", zhAlt: "星秘", en: "Arcane", elementTag: "arcane", elementAsset: "arcane",
    palettes: ["elem_arcane", "amethyst", "cyber_neon"],
    brushes: ["rune_ribbon", "crescent_blade", "arc_lightning"],
    derives: [null, { preset: "cyber_shift" }, { preset: "high_contrast" }],
    scene: "cathedral", mcEnv: "night_arena",
    apexBody: "magic_circle", apexBodyPro: "celestial_sword_array",
    tags: ["arcane", "star", "rune", "奥术", "符文"]
  },
  {
    key: "physical", zh: "剑意", zhAlt: "墨刃", en: "Physical", elementTag: "physical", elementAsset: null,
    palettes: ["ink", "obsidian_gold", "sakura", "mono"],
    brushes: ["crescent_blade", "ink_brush", "shard_edge"],
    derives: [null, { preset: "high_contrast" }, { preset: "golden_hour" }],
    scene: "cathedral", mcEnv: "day_plains",
    apexBody: "celestial_sword_array", apexBodyPro: "dimensional_slash",
    tags: ["physical", "steel", "ink", "sword", "物理", "斩击"]
  }
]);

// @section trait_defaults | 提供安全不越界的动态修饰默认参数表
export const SAFE_TRAIT_PARAMS = Object.freeze({
  afterimage: Object.freeze({ ghosts: 3, decay: 0.72 }),
  edge_crackle: Object.freeze({ bolts: 4, reach: 7 }),
  fbm_erosion: Object.freeze({ bite: 0.45, scale: 0.15 }),
  glitch_tear: Object.freeze({ shift: 4, chaos: 0.50 }),
  impact_frame: Object.freeze({ threshold: 0.48, invert: 1 }),
  cross_flare: Object.freeze({ flareLen: 20, count: 2 }),
  shock_rings: Object.freeze({ power: 0.80, rings: 2 }),
  chromatic_split: Object.freeze({ offset: 2, intensity: 0.85 }),
  speed_lines: Object.freeze({ density: 14, reach: 6 }),
  gravity_pull: Object.freeze({ count: 12, speed: 1.0 }),
  pixel_dither: Object.freeze({ strength: 0.55, cutoff: 4 }),
  heat_shimmer: Object.freeze({ amp: 1.6, freq: 0.16 }),
  runic_orbit: Object.freeze({ count: 5, radius: 22, tilt: 0.42 })
});

// @section body_safe_scale | 返回各白模主体不触边的安全缩放比例
export function safeBodyScale(bodyId) {
  switch (bodyId) {
    case "heavenly_thunder_dragon":
    case "celestial_sword_array":
    case "dragon_flame_cleave_pro":
    case "meteor_strike":
      return 0.78;
    case "dragon_flame_cleave":
    case "nuclear_plume":
    case "holy_pillar":
    case "singularity_eclipse":
      return 0.80;
    case "magic_circle":
    case "tornado_vortex":
    case "dimensional_slash":
    case "black_hole":
      return 0.84;
    default:
      return 0.88;
  }
}

// @section make_graph_builder | 构造确定性 vfx-file/1 节点图与连线助手
export function createGraphBuilder() {
  const nodes = [];
  const wires = [];
  let wireSeq = 1;
  return {
    addNode(id, type, x, y, data) {
      nodes.push({ id, type, x, y, bypass: false, data });
      return id;
    },
    wire(from, to, port) {
      wires.push({ id: `w_${wireSeq++}`, from, to, port });
    },
    build() {
      return { nodes, wires };
    }
  };
}

// @section wrap_vfx_file | 封装标准 vfx-file/1 工程文件对象
function wrapVfxFile({ id, name, category, subtype, elements, playback, anchor, stage, graph }) {
  return {
    format: "vfx-file/1",
    id,
    name,
    category,
    subtype,
    elements,
    pipeline: "pixel",
    playback,
    anchor,
    graph,
    stage,
    meta: {
      source: "template",
      prompt: null,
      createdAt: TEMPLATE_TIMESTAMP,
      updatedAt: TEMPLATE_TIMESTAMP
    }
  };
}

// @section make_meta_entry | 生成轻量级模板元数据索引条目与延迟构建器
function makeEntry({
  id, name, category, subtype, elements, paletteId, traits, shapeKind,
  playback, nodeCount, tags, build
}) {
  const fileName = `${id}.vfx.json`;
  const cleanTraits = [...new Set((traits || []).filter(Boolean))];
  const cleanTags = [...new Set([
    category, subtype, "pixel", "2d", shapeKind, playback.mode, paletteId,
    ...elements, ...cleanTraits, ...(tags || [])
  ].filter(Boolean))];
  return {
    id,
    meta: {
      id,
      dataId: id,
      file: fileName,
      fileName,
      name,
      category,
      subtype,
      pipeline: "pixel",
      elements: [...elements],
      paletteId,
      palette: paletteId,
      traits: cleanTraits,
      shapeKind,
      playbackMode: playback.mode,
      frames: playback.frames,
      fps: playback.fps,
      playback: { frames: playback.frames, fps: playback.fps, mode: playback.mode },
      nodes: nodeCount,
      curated: false,
      featured: false,
      tags: cleanTags
    },
    build
  };
}

// @section ribbon_geometries | 定义 10 套安全留边的近战条带斩击几何预设
const ATTACK_ARCHETYPES = [
  {
    key: "crescent", zh: "月牙弧斩", en: "Crescent Arc", subtype: "挥砍", frames: 20, trigger: 9,
    geom: { mode: "center", center: [[98, 98], [94, 28], [32, 24], [24, 82]], width: { start: 0.08, peak: 13, end: 0.12, peakAt: 0.54 }, bias: 0.25, flip: true }
  },
  {
    key: "sweep", zh: "横扫弧刃", en: "Horizontal Sweep", subtype: "挥砍", frames: 20, trigger: 8,
    geom: { mode: "center", center: [[22, 74], [48, 44], [82, 44], [106, 72]], width: { start: 0.1, peak: 12, end: 0.1, peakAt: 0.52 }, bias: 0.22, flip: false }
  },
  {
    key: "cleave", zh: "纵裂重劈", en: "Vertical Cleave", subtype: "重劈", frames: 22, trigger: 9,
    geom: { mode: "center", center: [[42, 22], [78, 38], [86, 76], [56, 104]], width: { start: 0.1, peak: 13.5, end: 0.14, peakAt: 0.58 }, bias: 0.28, flip: true }
  },
  {
    key: "uppercut", zh: "升龙挑斩", en: "Rising Uppercut", subtype: "挑斩", frames: 20, trigger: 9,
    geom: { mode: "center", center: [[30, 102], [26, 62], [58, 28], [96, 26]], width: { start: 0.08, peak: 12.5, end: 0.12, peakAt: 0.55 }, bias: 0.26, flip: false }
  },
  {
    key: "backhand", zh: "反手回斩", en: "Backhand Slash", subtype: "挥砍", frames: 20, trigger: 8,
    geom: { mode: "center", center: [[28, 96], [36, 32], [92, 26], [102, 82]], width: { start: 0.08, peak: 12, end: 0.1, peakAt: 0.5 }, bias: 0.24, flip: false }
  },
  {
    key: "spin240", zh: "回旋环斩", en: "Spinning Ring Slash", subtype: "旋斩", frames: 22, trigger: 10,
    geom: { mode: "center", center: [[96, 86], [96, 26], [32, 26], [34, 92]], width: { start: 0.09, peak: 11.5, end: 0.11, peakAt: 0.52 }, bias: 0.24, flip: true },
    zSplit: { enabled: true, at: 0.45, backFirst: true }
  },
  {
    key: "lance", zh: "穿刺突刃", en: "Piercing Thrust", subtype: "突刺", frames: 18, trigger: 7,
    geom: { mode: "center", center: [[22, 68], [50, 62], [80, 60], [106, 62]], width: { start: 0.06, peak: 10, end: 0.16, peakAt: 0.72 }, bias: 0.18, flip: false }
  },
  {
    key: "dual_heavy", zh: "双轨重刃", en: "Dual Heavy Blade", subtype: "重劈", frames: 22, trigger: 10,
    geom: {
      mode: "dual",
      center: [[98, 96], [92, 28], [34, 24], [26, 84]],
      inner: [[92, 92], [82, 42], [44, 38], [36, 80]],
      width: { start: 0.1, peak: 13, end: 0.12, peakAt: 0.55 }, bias: 0.25, flip: true
    }
  },
  {
    key: "mirror_x", zh: "双刃对斩", en: "Twin Mirror Slash", subtype: "双斩", frames: 20, trigger: 9,
    geom: { mode: "center", center: [[94, 94], [88, 34], [48, 28], [38, 74]], width: { start: 0.08, peak: 11, end: 0.1, peakAt: 0.52 }, bias: 0.24, flip: true },
    transform: { mirrorX: true }
  },
  {
    key: "echo_twin", zh: "残光二连斩", en: "Echo Double Slash", subtype: "连斩", frames: 24, trigger: 9,
    geom: { mode: "center", center: [[98, 94], [90, 28], [36, 26], [26, 80]], width: { start: 0.08, peak: 11.5, end: 0.1, peakAt: 0.52 }, bias: 0.24, flip: true },
    echoLayer: true
  }
];

// @section build_attack_recipes | 生成 295 套近战挥砍类 2D 模板（配合 5 套精选共 300 套）
function appendAttackRecipes(out) {
  const styles = [
    { key: "crisp", zh: "锋芒", palIdx: 0, brushIdx: 0, deriveIdx: 0, traits: ["cross_flare"] },
    { key: "surge", zh: "裂空", palIdx: 1, brushIdx: 1, deriveIdx: 0, traits: ["afterimage", "fbm_erosion"] },
    { key: "overdrive", zh: "极意", palIdx: 2, brushIdx: 2, deriveIdx: 1, traits: ["chromatic_split", "speed_lines"] }
  ];

  for (let ai = 0; ai < ATTACK_ARCHETYPES.length; ai++) {
    const arch = ATTACK_ARCHETYPES[ai];
    for (let ti = 0; ti < THEMES.length; ti++) {
      const theme = THEMES[ti];
      const styleLimit = (ai < 5 && ti < 11) ? 3 : 2;
      for (let si = 0; si < styleLimit; si++) {
        const st = styles[si];
        const id = `tpl_attack_${theme.key}_${arch.key}_${st.key}`;
        const paletteId = theme.palettes[st.palIdx % theme.palettes.length];
        const brushId = theme.brushes[st.brushIdx % theme.brushes.length];
        const derive = theme.derives[st.deriveIdx % theme.derives.length];
        const name = `${si === 1 ? theme.zhAlt : theme.zh}${arch.zh}·${st.zh}`;
        const hasEl = Boolean(theme.elementAsset);
        const layerCount = arch.echoLayer ? 2 : 1;
        const nodeCount = 2 + (hasEl ? 1 : 0) + st.traits.length + layerCount;
        const playback = { mode: "oneshot", frames: arch.frames, fps: 24 };
        const extraTags = [arch.en, brushId, ...(arch.transform ? ["symmetry"] : []), ...(arch.echoLayer ? ["multilayer"] : []), ...(derive ? ["derived_palette"] : [])];

        out.push(makeEntry({
          id, name, category: "attack", subtype: arch.subtype,
          elements: [theme.elementTag], paletteId, traits: st.traits, shapeKind: "ribbon",
          playback, nodeCount, tags: [...theme.tags, ...extraTags],
          build() {
            const g = createGraphBuilder();
            const seed = fnv1aSeed(id);
            g.addNode("n_tex", "texture", 60, 60, { assetId: brushId });
            g.addNode("n_pal", "palette", 60, 190, derive ? { assetId: paletteId, derive } : { assetId: paletteId });
            if (hasEl) g.addNode("n_el", "element", 210, 100, { assetId: theme.elementAsset });
            st.traits.forEach((tr, k) => {
              g.addNode(`n_tr_${k + 1}`, "trait", 210, 230 + k * 120, { assetId: tr, params: { ...SAFE_TRAIT_PARAMS[tr] } });
            });
            const ribData = {
              name: `${theme.zh}${arch.zh}`,
              seed,
              frameStart: 4,
              frameEnd: 14,
              peakFrame: 9,
              zSplit: arch.zSplit ? { ...arch.zSplit } : { enabled: false, at: 0.42, backFirst: true },
              geometry: structuredClone(arch.geom),
              ...(arch.transform ? { transform: { ...arch.transform } } : {})
            };
            g.addNode("n_rib_1", "ribbon", 430, 140, ribData);
            g.wire("n_tex", "n_rib_1", "texture");
            g.wire("n_pal", "n_rib_1", "palette");
            if (hasEl) g.wire("n_el", "n_rib_1", "element");
            st.traits.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_rib_1", "trait"));

            if (arch.echoLayer) {
              const echoData = {
                name: `${theme.zh}追光残刃`,
                seed: seed + 17,
                frameStart: 4,
                frameEnd: 14,
                peakFrame: 9,
                timeOffset: 3,
                blend: "add",
                opacity: 0.72,
                zSplit: { enabled: false, at: 0.42, backFirst: true },
                geometry: structuredClone(arch.geom),
                transform: { mirrorX: true }
              };
              g.addNode("n_rib_2", "ribbon", 430, 340, echoData);
              g.wire("n_tex", "n_rib_2", "texture");
              g.wire("n_pal", "n_rib_2", "palette");
            }
            return wrapVfxFile({
              id, name, category: "attack", subtype: arch.subtype,
              elements: [theme.elementTag], playback,
              anchor: { type: "weapon", offset: [0, 0], scale: 1 },
              stage: { scene: theme.scene, target: "dummy", zoom: 2, triggerFrame: arch.trigger },
              graph: g.build()
            });
          }
        }));
      }
    }
  }
}

// @section combo_archetypes | 定义 10 套多曲线与多段连击自定义形态骨架
const COMBO_ARCHETYPES = [
  {
    key: "cross_x", zh: "十字交错斩", en: "Cross X Cleave", subtype: "连斩", frames: 24, trigger: 10,
    makeCurves: (b0, b1) => [
      { mode: "bezier", points: [[28, 30], [52, 50], [76, 74], [98, 98]], frameStart: 2, frameEnd: 13, peakFrame: 7, widthPeak: 11, brushId: b0 },
      { mode: "bezier", points: [[98, 30], [76, 52], [52, 74], [28, 98]], frameStart: 7, frameEnd: 18, peakFrame: 12, widthPeak: 11.5, brushId: b1 }
    ]
  },
  {
    key: "z_flash", zh: "折闪三段斩", en: "Z Flash Triple Cut", subtype: "三连斩", frames: 28, trigger: 12,
    makeCurves: (b0, b1) => [
      { mode: "bezier", points: [[30, 36], [54, 32], [76, 34], [96, 40]], frameStart: 2, frameEnd: 11, peakFrame: 6, widthPeak: 9.5, brushId: b0 },
      { mode: "bezier", points: [[94, 42], [72, 56], [54, 68], [32, 82]], frameStart: 7, frameEnd: 17, peakFrame: 12, widthPeak: 10.5, brushId: b1 },
      { mode: "bezier", points: [[32, 86], [56, 92], [78, 90], [96, 82]], frameStart: 12, frameEnd: 22, peakFrame: 17, widthPeak: 11, brushId: b0 }
    ]
  },
  {
    key: "triple_flurry", zh: "连环三弧斩", en: "Triple Arc Flurry", subtype: "三连斩", frames: 28, trigger: 13,
    makeCurves: (b0, b1) => [
      { mode: "bezier", points: [[96, 86], [86, 36], [46, 30], [30, 62]], frameStart: 2, frameEnd: 12, peakFrame: 7, widthPeak: 10, brushId: b0 },
      { mode: "bezier", points: [[30, 88], [42, 34], [84, 30], [98, 66]], frameStart: 8, frameEnd: 18, peakFrame: 13, widthPeak: 11, brushId: b1 },
      { mode: "bezier", points: [[24, 66], [50, 46], [80, 46], [104, 68]], frameStart: 13, frameEnd: 23, peakFrame: 18, widthPeak: 12, brushId: b0 }
    ]
  },
  {
    key: "scissor_fang", zh: "双牙剪裂斩", en: "Scissor Twin Fang", subtype: "合击", frames: 24, trigger: 11,
    withHitBurst: true,
    makeCurves: (b0, b1) => [
      { mode: "bezier", points: [[26, 40], [56, 32], [84, 50], [96, 78]], frameStart: 3, frameEnd: 14, peakFrame: 9, widthPeak: 11, brushId: b0 },
      { mode: "bezier", points: [[26, 88], [56, 96], [84, 78], [96, 50]], frameStart: 3, frameEnd: 14, peakFrame: 9, widthPeak: 11, brushId: b1 }
    ]
  },
  {
    key: "crescent_thrust", zh: "弧斩接贯刺", en: "Arc Into Thrust", subtype: "派生连击", frames: 26, trigger: 13,
    makeCurves: (b0, b1) => [
      { mode: "bezier", points: [[94, 94], [90, 32], [38, 28], [28, 78]], frameStart: 2, frameEnd: 13, peakFrame: 8, widthPeak: 11.5, brushId: b0 },
      { mode: "bezier", points: [[22, 66], [52, 64], [82, 62], [106, 62]], frameStart: 10, frameEnd: 21, peakFrame: 15, widthPeak: 10.5, brushId: b1 }
    ]
  },
  {
    key: "cyclone_ring", zh: "双环旋风斩", en: "Cyclone Double Ring", subtype: "旋斩", frames: 26, trigger: 10,
    makeCurves: (b0, b1) => [
      { mode: "ellipse", cx: 64, cy: 64, rx: 34, ry: 22, frameStart: 2, frameEnd: 16, peakFrame: 9, widthPeak: 9.5, brushId: b0 },
      { mode: "ellipse", cx: 64, cy: 64, rx: 24, ry: 34, frameStart: 7, frameEnd: 21, peakFrame: 14, widthPeak: 9.5, brushId: b1 }
    ]
  },
  {
    key: "star_four", zh: "四星连星闪", en: "Four Star Radial Cut", subtype: "星阵斩", frames: 24, trigger: 10,
    transform: { radialSymmetry: 4 },
    makeCurves: (b0) => [
      { mode: "bezier", points: [[64, 58], [76, 44], [90, 42], [100, 56]], frameStart: 3, frameEnd: 16, peakFrame: 9, widthPeak: 9.5, brushId: b0 }
    ]
  },
  {
    key: "dragon_fang", zh: "升落双龙牙", en: "Rising Falling Fang", subtype: "二段斩", frames: 26, trigger: 11,
    makeCurves: (b0, b1) => [
      { mode: "bezier", points: [[30, 98], [32, 54], [60, 28], [94, 30]], frameStart: 2, frameEnd: 13, peakFrame: 7, widthPeak: 11.5, brushId: b0 },
      { mode: "bezier", points: [[94, 30], [92, 68], [66, 96], [34, 94]], frameStart: 9, frameEnd: 21, peakFrame: 15, widthPeak: 12, brushId: b1 }
    ]
  },
  {
    key: "mirror_cross", zh: "镜界四象斩", en: "Mirror Quad Slash", subtype: "四象斩", frames: 24, trigger: 9,
    transform: { mirrorX: true, mirrorY: true },
    makeCurves: (b0) => [
      { mode: "bezier", points: [[66, 56], [80, 36], [96, 36], [100, 54]], frameStart: 3, frameEnd: 16, peakFrame: 9, widthPeak: 9.5, brushId: b0 }
    ]
  },
  {
    key: "lotus_six", zh: "六瓣莲华斩", en: "Six Petal Lotus Slash", subtype: "莲华斩", frames: 24, trigger: 10,
    transform: { radialSymmetry: 6 },
    makeCurves: (b0) => [
      { mode: "bezier", points: [[64, 56], [74, 38], [88, 36], [94, 50]], frameStart: 3, frameEnd: 17, peakFrame: 10, widthPeak: 8.5, brushId: b0 }
    ]
  }
];

// @section build_combo_recipes | 生成 240 套多段连击自定义形态 2D 模板
function appendComboRecipes(out) {
  const styles = [
    { key: "blade", zh: "迅影", palIdx: 0, deriveIdx: 0, traits: ["cross_flare", "afterimage"] },
    { key: "prism", zh: "幻裂", palIdx: 1, deriveIdx: 1, traits: ["chromatic_split", "speed_lines"] }
  ];
  for (const arch of COMBO_ARCHETYPES) {
    for (const theme of THEMES) {
      for (let si = 0; si < styles.length; si++) {
        const st = styles[si];
        const id = `tpl_combo_${theme.key}_${arch.key}_${st.key}`;
        const paletteId = theme.palettes[st.palIdx % theme.palettes.length];
        const derive = theme.derives[st.deriveIdx % theme.derives.length];
        const b0 = theme.brushes[si % theme.brushes.length];
        const b1 = theme.brushes[(si + 1) % theme.brushes.length];
        const name = `${si === 1 ? theme.zhAlt : theme.zh}${arch.zh}·${st.zh}`;
        const hasEl = Boolean(theme.elementAsset);
        const layerCount = arch.withHitBurst ? 2 : 1;
        const nodeCount = 1 + (hasEl ? 1 : 0) + st.traits.length + layerCount;
        const playback = { mode: "oneshot", frames: arch.frames, fps: 24 };

        out.push(makeEntry({
          id, name, category: "combo", subtype: arch.subtype,
          elements: [theme.elementTag], paletteId, traits: st.traits, shapeKind: "custom_shape",
          playback, nodeCount,
          tags: [...theme.tags, arch.en, "combo", "custom_shape", ...(arch.transform ? ["symmetry"] : []), ...(arch.withHitBurst ? ["multilayer"] : [])],
          build() {
            const g = createGraphBuilder();
            const seed = fnv1aSeed(id);
            g.addNode("n_pal", "palette", 60, 140, derive ? { assetId: paletteId, derive } : { assetId: paletteId });
            if (hasEl) g.addNode("n_el", "element", 210, 80, { assetId: theme.elementAsset });
            st.traits.forEach((tr, k) => {
              g.addNode(`n_tr_${k + 1}`, "trait", 210, 210 + k * 120, { assetId: tr, params: { ...SAFE_TRAIT_PARAMS[tr] } });
            });
            g.addNode("n_cs_1", "custom_shape", 440, 140, {
              name: `${theme.zh}${arch.zh}`,
              seed,
              frameCount: arch.frames,
              curves: arch.makeCurves(b0, b1),
              ...(arch.transform ? { transform: { ...arch.transform } } : {})
            });
            g.wire("n_pal", "n_cs_1", "palette");
            if (hasEl) g.wire("n_el", "n_cs_1", "element");
            st.traits.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_cs_1", "trait"));

            if (arch.withHitBurst) {
              g.addNode("n_hit", "body", 440, 340, {
                assetId: "hit_burst",
                seed: seed + 31,
                frameStart: 8,
                offsetX: 16,
                offsetY: 0,
                scale: 0.72,
                blend: "add"
              });
              g.wire("n_pal", "n_hit", "palette");
            }
            return wrapVfxFile({
              id, name, category: "combo", subtype: arch.subtype,
              elements: [theme.elementTag], playback,
              anchor: { type: "weapon", offset: [0, 0], scale: 1 },
              stage: { scene: theme.scene, target: "dummy", zoom: 2, triggerFrame: arch.trigger },
              graph: g.build()
            });
          }
        }));
      }
    }
  }
}

// @section projectile_archetypes | 定义 8 套弹道飞行与末端命中原型
const PROJECTILE_ARCHETYPES = [
  { key: "orb_arc", zh: "弧光法球", en: "Arc Orb", subtype: "法球", shape: "orb", path: "arc", easing: "linear", frames: 22, trigger: 13, start: [22, 68], end: [102, 64], arcHeight: 14, headRadius: 5.5, trailLen: 0.42 },
  { key: "arrow_linear", zh: "穿云疾箭", en: "Piercing Arrow", subtype: "箭矢", shape: "arrow", path: "linear", easing: "accel", frames: 20, trigger: 11, start: [20, 64], end: [104, 64], arcHeight: 0, headRadius: 5, trailLen: 0.46 },
  { key: "bolt_wave", zh: "蛇行魔弹", en: "Wave Bolt", subtype: "魔弹", shape: "bolt", path: "wave", easing: "linear", frames: 22, trigger: 13, start: [22, 64], end: [102, 64], waveAmp: 9, waveCycles: 2, headRadius: 5, trailLen: 0.40 },
  { key: "shard_curve", zh: "旋晶飞刃", en: "Curved Shard", subtype: "飞刃", shape: "shard", path: "curve", easing: "easeOut", frames: 22, trigger: 12, start: [22, 76], end: [102, 54], headRadius: 5.5, trailLen: 0.44, motion: { enabled: true, points: [[22, 76], [46, 36], [78, 86], [102, 54]], easing: "easeOut" } },
  { key: "twin_salvo", zh: "双轨齐射", en: "Twin Salvo", subtype: "齐射", shape: "arrow", path: "arc", easing: "accel", frames: 22, trigger: 12, start: [22, 50], end: [102, 60], arcHeight: 10, headRadius: 4.8, trailLen: 0.38, transform: { mirrorY: true } },
  { key: "homing_orb", zh: "追踪灵弹", en: "Homing Spirit Orb", subtype: "追踪弹", shape: "orb", path: "curve", easing: "easeInOut", frames: 24, trigger: 14, start: [22, 82], end: [102, 56], headRadius: 5.2, trailLen: 0.45, motion: { enabled: true, points: [[22, 82], [44, 34], [76, 34], [102, 56]], easing: "easeInOut" } },
  { key: "orb_impact", zh: "爆裂轰球", en: "Explosive Orb", subtype: "爆弹", shape: "orb", path: "arc", easing: "accel", frames: 26, trigger: 13, start: [22, 68], end: [98, 64], arcHeight: 14, headRadius: 5.5, trailLen: 0.40, hitBody: "hit_burst" },
  { key: "lance_shatter", zh: "碎晶贯矢", en: "Shatter Lance", subtype: "碎晶矢", shape: "shard", path: "linear", easing: "accel", frames: 26, trigger: 12, start: [20, 64], end: [96, 64], arcHeight: 0, headRadius: 5.2, trailLen: 0.44, hitBody: "ice_shatter" }
];

// @section build_projectile_recipes | 生成 256 套弹道飞行 2D 模板（配合 4 套精选共 260 套）
function appendProjectileRecipes(out) {
  const styles = [
    { key: "swift", zh: "疾袭", palIdx: 0, brushIdx: 0, deriveIdx: 0, traits: ["afterimage"] },
    { key: "spark", zh: "星尾", palIdx: 1, brushIdx: 1, deriveIdx: 0, traits: ["cross_flare"] },
    { key: "overcharge", zh: "过载", palIdx: 2, brushIdx: 0, deriveIdx: 1, traits: ["fbm_erosion", "chromatic_split"] }
  ];
  for (let ai = 0; ai < PROJECTILE_ARCHETYPES.length; ai++) {
    const arch = PROJECTILE_ARCHETYPES[ai];
    for (let ti = 0; ti < THEMES.length; ti++) {
      const theme = THEMES[ti];
      const styleLimit = ti < 8 ? 3 : 2; // 8*8*3 + 8*4*2 = 192 + 64 = 256
      for (let si = 0; si < styleLimit; si++) {
        const st = styles[si];
        const id = `tpl_proj_${theme.key}_${arch.key}_${st.key}`;
        const paletteId = theme.palettes[st.palIdx % theme.palettes.length];
        const brushId = theme.brushes[st.brushIdx % theme.brushes.length];
        const derive = theme.derives[st.deriveIdx % theme.derives.length];
        const name = `${si === 1 ? theme.zhAlt : theme.zh}${arch.zh}·${st.zh}`;
        const hasEl = Boolean(theme.elementAsset);
        const layerCount = arch.hitBody ? 2 : 1;
        const nodeCount = 2 + (hasEl ? 1 : 0) + st.traits.length + layerCount;
        const playback = { mode: "travel", frames: arch.frames, fps: 24 };

        out.push(makeEntry({
          id, name, category: "projectile", subtype: arch.subtype,
          elements: [theme.elementTag], paletteId, traits: st.traits, shapeKind: "projectile",
          playback, nodeCount,
          tags: [...theme.tags, arch.en, arch.shape, arch.path, brushId, ...(arch.hitBody ? ["multilayer"] : []), ...(arch.transform ? ["symmetry"] : [])],
          build() {
            const g = createGraphBuilder();
            const seed = fnv1aSeed(id);
            g.addNode("n_tex", "texture", 60, 60, { assetId: brushId });
            g.addNode("n_pal", "palette", 60, 190, derive ? { assetId: paletteId, derive } : { assetId: paletteId });
            if (hasEl) g.addNode("n_el", "element", 210, 90, { assetId: theme.elementAsset });
            st.traits.forEach((tr, k) => {
              g.addNode(`n_tr_${k + 1}`, "trait", 210, 220 + k * 120, { assetId: tr, params: { ...SAFE_TRAIT_PARAMS[tr] } });
            });
            g.addNode("n_proj", "projectile", 430, 130, {
              name: `${theme.zh}${arch.zh}`,
              shape: arch.shape,
              path: arch.path,
              easing: arch.easing,
              start: [...arch.start],
              end: [...arch.end],
              arcHeight: arch.arcHeight ?? 12,
              waveAmp: arch.waveAmp ?? 8,
              waveCycles: arch.waveCycles ?? 2,
              frameStart: 1,
              frameEnd: arch.trigger,
              headRadius: arch.headRadius,
              trailLen: arch.trailLen,
              seed,
              ...(arch.motion ? { motion: structuredClone(arch.motion) } : {}),
              ...(arch.transform ? { transform: { ...arch.transform } } : {})
            });
            g.wire("n_tex", "n_proj", "texture");
            g.wire("n_pal", "n_proj", "palette");
            if (hasEl) g.wire("n_el", "n_proj", "element");
            st.traits.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_proj", "trait"));

            if (arch.hitBody) {
              g.addNode("n_hit", "body", 430, 340, {
                assetId: arch.hitBody,
                seed: seed + 29,
                frameStart: arch.trigger - 1,
                offsetX: 28,
                offsetY: 0,
                scale: 0.74
              });
              g.wire("n_pal", "n_hit", "palette");
              if (hasEl) g.wire("n_el", "n_hit", "element");
            }
            return wrapVfxFile({
              id, name, category: "projectile", subtype: arch.subtype,
              elements: [theme.elementTag], playback,
              anchor: { type: "caster_to_target", offset: [0, 0], scale: 1 },
              stage: { scene: theme.scene, target: "dummy", zoom: 2, triggerFrame: arch.trigger },
              graph: g.build()
            });
          }
        }));
      }
    }
  }
}

// @section beam_archetypes | 定义 7 套安全留边激光射线原型
const BEAM_ARCHETYPES = [
  { key: "lance", zh: "集束光枪", en: "Focused Beam Lance", subtype: "光束", start: [28, 64], end: [100, 64], width: 9, jagged: 0.10, pulseFreq: 2.0, charge: 3, hold: 9, fade: 5, frames: 22 },
  { key: "cannon", zh: "湮灭重炮", en: "Heavy Annihilation Beam", subtype: "重炮", start: [28, 64], end: [100, 64], width: 12, jagged: 0.16, pulseFreq: 2.4, charge: 4, hold: 10, fade: 5, frames: 24 },
  { key: "jagged_rail", zh: "裂弧电轨", en: "Jagged Rail Beam", subtype: "电弧束", start: [28, 64], end: [100, 64], width: 9.5, jagged: 0.30, pulseFreq: 3.2, charge: 3, hold: 9, fade: 5, frames: 22 },
  { key: "twin_beam", zh: "双轨聚束", en: "Twin Converging Beam", subtype: "双光束", start: [28, 48], end: [100, 62], width: 8, jagged: 0.14, pulseFreq: 2.2, charge: 3, hold: 9, fade: 5, frames: 22, transform: { mirrorY: true } },
  { key: "sky_pillar", zh: "天降光柱", en: "Orbital Sky Pillar", subtype: "天柱", start: [64, 28], end: [64, 100], width: 11, jagged: 0.12, pulseFreq: 2.0, charge: 4, hold: 9, fade: 5, frames: 24, anchor: "ground" },
  { key: "cross_ray", zh: "四向星射线", en: "Four Way Cross Ray", subtype: "十字束", start: [64, 64], end: [98, 64], width: 7.5, jagged: 0.12, pulseFreq: 2.4, charge: 3, hold: 9, fade: 5, frames: 22, transform: { radialSymmetry: 4 }, anchor: "caster" },
  { key: "charge_burst", zh: "蓄能爆裂束", en: "Charged Impact Beam", subtype: "爆裂束", start: [28, 64], end: [96, 64], width: 10, jagged: 0.16, pulseFreq: 2.5, charge: 4, hold: 9, fade: 5, frames: 24, withHit: true }
];

// @section build_beam_recipes | 生成 168 套激光射线 2D 模板
function appendBeamRecipes(out) {
  const styles = [
    { key: "pure", zh: "贯辉", palIdx: 0, deriveIdx: 0, traits: ["cross_flare"] },
    { key: "prism", zh: "震裂", palIdx: 1, deriveIdx: 1, traits: ["heat_shimmer", "fbm_erosion"] }
  ];
  for (const arch of BEAM_ARCHETYPES) {
    for (const theme of THEMES) {
      for (let si = 0; si < styles.length; si++) {
        const st = styles[si];
        const id = `tpl_beam_${theme.key}_${arch.key}_${st.key}`;
        const paletteId = theme.palettes[st.palIdx % theme.palettes.length];
        const derive = theme.derives[st.deriveIdx % theme.derives.length];
        const name = `${si === 1 ? theme.zhAlt : theme.zh}${arch.zh}·${st.zh}`;
        const hasEl = Boolean(theme.elementAsset);
        const traitList = (arch.key === "jagged_rail" && si === 0 && theme.key !== "lightning") ? ["edge_crackle"] : st.traits;
        const layerCount = arch.withHit ? 2 : 1;
        const nodeCount = 1 + (hasEl ? 1 : 0) + traitList.length + layerCount;
        const playback = { mode: "travel", frames: arch.frames, fps: 24 };

        out.push(makeEntry({
          id, name, category: "beam", subtype: arch.subtype,
          elements: [theme.elementTag], paletteId, traits: traitList, shapeKind: "beam",
          playback, nodeCount,
          tags: [...theme.tags, arch.en, "beam", "laser", ...(arch.transform ? ["symmetry"] : []), ...(arch.withHit ? ["multilayer"] : [])],
          build() {
            const g = createGraphBuilder();
            const seed = fnv1aSeed(id);
            g.addNode("n_pal", "palette", 60, 140, derive ? { assetId: paletteId, derive } : { assetId: paletteId });
            if (hasEl) g.addNode("n_el", "element", 210, 80, { assetId: theme.elementAsset });
            traitList.forEach((tr, k) => {
              g.addNode(`n_tr_${k + 1}`, "trait", 210, 210 + k * 120, { assetId: tr, params: { ...SAFE_TRAIT_PARAMS[tr] } });
            });
            g.addNode("n_beam", "beam", 440, 130, {
              name: `${theme.zh}${arch.zh}`,
              start: [...arch.start],
              end: [...arch.end],
              width: arch.width,
              frameStart: 1,
              chargeFrames: arch.charge,
              holdFrames: arch.hold,
              fadeFrames: arch.fade,
              jagged: arch.jagged,
              pulseFreq: arch.pulseFreq,
              endFlare: true,
              seed,
              ...(arch.transform ? { transform: { ...arch.transform } } : {})
            });
            g.wire("n_pal", "n_beam", "palette");
            if (hasEl) g.wire("n_el", "n_beam", "element");
            traitList.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_beam", "trait"));

            if (arch.withHit) {
              g.addNode("n_hit", "body", 440, 340, {
                assetId: "hit_burst",
                seed: seed + 19,
                frameStart: 5,
                offsetX: 30,
                offsetY: 0,
                scale: 0.70,
                blend: "add"
              });
              g.wire("n_pal", "n_hit", "palette");
            }
            return wrapVfxFile({
              id, name, category: "beam", subtype: arch.subtype,
              elements: [theme.elementTag], playback,
              anchor: { type: arch.anchor || "caster_to_target", offset: [0, 0], scale: 1 },
              stage: { scene: theme.scene, target: "dummy", zoom: 2, triggerFrame: 5 },
              graph: g.build()
            });
          }
        }));
      }
    }
  }
}

// @section aoe_archetypes | 定义 9 套范围爆发原型（含校准安全缩放防裁切）
const AOE_ARCHETYPES = [
  { key: "plume", zh: "爆裂蘑菇云", en: "Blast Plume", subtype: "爆炸", bodyId: "nuclear_plume", frames: 32, trigger: 6 },
  { key: "meteor", zh: "天坠陨星", en: "Meteor Impact", subtype: "陨石", bodyId: "meteor_strike", frames: 30, trigger: 8 },
  { key: "pillar", zh: "天柱裁决", en: "Judgment Pillar", subtype: "光柱", bodyId: "holy_pillar", frames: 32, trigger: 7 },
  { key: "tornado", zh: "旋涡龙卷", en: "Vortex Tornado", subtype: "龙卷", bodyId: "tornado_vortex", frames: 32, trigger: 6 },
  { key: "black_hole", zh: "引力坍缩", en: "Gravity Singularity", subtype: "领域", bodyId: "black_hole", frames: 36, trigger: 10 },
  { key: "sigil_nova", zh: "法阵爆散", en: "Sigil Nova", subtype: "法阵爆", bodyId: "magic_circle", frames: 32, trigger: 10, secondaryBody: "hit_burst" },
  { key: "eclipse", zh: "天蚀崩界", en: "Eclipse Collapse", subtype: "崩界", bodyId: "singularity_eclipse", frames: 36, trigger: 12 },
  { key: "flame_array", zh: "裂阵轰灭", en: "Inferno Cleave Array", subtype: "裂阵", bodyId: "dragon_flame_cleave_pro", frames: 36, trigger: 11 },
  { key: "radial_nova", zh: "六向星爆环", en: "Radial Star Nova", subtype: "冲击环", radialRibbon: true, frames: 24, trigger: 9 }
];

// @section build_aoe_recipes | 生成 216 套范围爆发 2D 模板（配合 4 套精选共 220 套）
function appendAoeRecipes(out) {
  const comps = [
    { key: "core", zh: "爆发", palIdx: 0, deriveIdx: 0, traits: ["shock_rings"], dualSigil: false },
    { key: "domain", zh: "领域", palIdx: 1, deriveIdx: 1, traits: ["heat_shimmer", "chromatic_split"], dualSigil: true }
  ];
  for (const arch of AOE_ARCHETYPES) {
    for (const theme of THEMES) {
      for (let ci = 0; ci < comps.length; ci++) {
        const comp = comps[ci];
        const id = `tpl_aoe_${theme.key}_${arch.key}_${comp.key}`;
        const paletteId = theme.palettes[comp.palIdx % theme.palettes.length];
        const derive = theme.derives[comp.deriveIdx % theme.derives.length];
        const name = `${ci === 1 ? theme.zhAlt : theme.zh}${arch.zh}·${comp.zh}`;
        const hasEl = Boolean(theme.elementAsset);
        const shapeKind = arch.radialRibbon ? "ribbon" : "body";
        const extraLayer = Boolean(arch.secondaryBody || comp.dualSigil);
        const nodeCount = 1 + (arch.radialRibbon ? 1 : 0) + (hasEl ? 1 : 0) + comp.traits.length + (extraLayer ? 2 : 1);
        const playback = { mode: "oneshot", frames: arch.frames, fps: 24 };

        out.push(makeEntry({
          id, name, category: "aoe", subtype: arch.subtype,
          elements: [theme.elementTag], paletteId, traits: comp.traits, shapeKind,
          playback, nodeCount,
          tags: [...theme.tags, arch.en, "aoe", ...(arch.bodyId ? [arch.bodyId] : ["symmetry"]), ...(extraLayer ? ["multilayer"] : [])],
          build() {
            const g = createGraphBuilder();
            const seed = fnv1aSeed(id);
            g.addNode("n_pal", "palette", 60, 140, derive ? { assetId: paletteId, derive } : { assetId: paletteId });
            if (hasEl) g.addNode("n_el", "element", 210, 70, { assetId: theme.elementAsset });
            comp.traits.forEach((tr, k) => {
              g.addNode(`n_tr_${k + 1}`, "trait", 210, 200 + k * 120, { assetId: tr, params: { ...SAFE_TRAIT_PARAMS[tr] } });
            });

            if (arch.radialRibbon) {
              const brushId = theme.brushes[0];
              g.addNode("n_tex", "texture", 60, 40, { assetId: brushId });
              g.addNode("n_rib", "ribbon", 440, 130, {
                name: `${theme.zh}星爆环`,
                seed,
                frameStart: 3,
                frameEnd: 16,
                peakFrame: 9,
                transform: { radialSymmetry: ci === 0 ? 6 : 8 },
                zSplit: { enabled: false, at: 0.42, backFirst: true },
                geometry: { mode: "center", center: [[64, 58], [74, 38], [90, 38], [96, 54]], width: { start: 0.08, peak: 9.5, end: 0.1, peakAt: 0.5 }, bias: 0.22, flip: true }
              });
              g.wire("n_tex", "n_rib", "texture");
              g.wire("n_pal", "n_rib", "palette");
              if (hasEl) g.wire("n_el", "n_rib", "element");
              comp.traits.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_rib", "trait"));

              if (comp.dualSigil) {
                g.addNode("n_hit", "body", 440, 340, { assetId: "hit_burst", seed: seed + 13, frameStart: 5, offsetX: 0, offsetY: 0, scale: 0.78, blend: "add" });
                g.wire("n_pal", "n_hit", "palette");
              }
            } else {
              if (comp.dualSigil && !arch.secondaryBody) {
                g.addNode("n_base", "body", 440, 70, {
                  assetId: "magic_circle",
                  seed: seed + 11,
                  frameStart: 0,
                  offsetX: 0,
                  offsetY: 8,
                  scale: 0.76,
                  opacity: 0.82
                });
                g.wire("n_pal", "n_base", "palette");
              }
              g.addNode("n_body", "body", 440, 220, {
                assetId: arch.bodyId,
                seed,
                frameStart: (comp.dualSigil && !arch.secondaryBody) ? 3 : 0,
                offsetX: 0,
                offsetY: 0,
                scale: safeBodyScale(arch.bodyId),
                ...(comp.dualSigil && !arch.secondaryBody ? { blend: "max" } : {})
              });
              g.wire("n_pal", "n_body", "palette");
              if (hasEl) g.wire("n_el", "n_body", "element");
              comp.traits.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_body", "trait"));

              if (arch.secondaryBody) {
                g.addNode("n_sub", "body", 440, 380, {
                  assetId: arch.secondaryBody,
                  seed: seed + 23,
                  frameStart: 9,
                  offsetX: 0,
                  offsetY: 0,
                  scale: 0.80,
                  blend: "add"
                });
                g.wire("n_pal", "n_sub", "palette");
              }
            }

            return wrapVfxFile({
              id, name, category: "aoe", subtype: arch.subtype,
              elements: [theme.elementTag], playback,
              anchor: { type: "ground", offset: [0, 0], scale: 1 },
              stage: { scene: theme.scene, target: "dummy", zoom: 2, triggerFrame: arch.trigger },
              graph: g.build()
            });
          }
        }));
      }
    }
  }
}

// @section impact_archetypes | 定义 8 套受击反馈与会心爆点原型
const IMPACT_ARCHETYPES = [
  { key: "hit_burst", zh: "十字爆点", en: "Cross Hit Burst", subtype: "爆点", bodyId: "hit_burst", frames: 18, trigger: 4 },
  { key: "shatter", zh: "碎晶迸裂", en: "Crystal Shatter", subtype: "碎裂", bodyId: "ice_shatter", frames: 18, trigger: 5 },
  { key: "dim_cut", zh: "次元断痕", en: "Dimensional Cut", subtype: "断斩", bodyId: "dimensional_slash", frames: 28, trigger: 10 },
  { key: "radial_spark", zh: "六向飞星爆", en: "Six Way Spark", subtype: "火花", radialRibbon: true, frames: 18, trigger: 6 },
  { key: "cross_flash", zh: "十字斩闪", en: "Cross Impact Flash", subtype: "斩闪", crossShape: true, frames: 18, trigger: 6 },
  { key: "slam_ring", zh: "重击震环", en: "Ground Slam Ring", subtype: "震环", bodyId: "hit_burst", ringOverlay: true, frames: 20, trigger: 5 },
  { key: "guard_break", zh: "破防强震", en: "Guard Break Impact", subtype: "破防", bodyId: "ice_shatter", impactFrame: true, frames: 20, trigger: 6 },
  { key: "crit_echo", zh: "会心二段爆", en: "Critical Echo Hit", subtype: "会心", bodyId: "hit_burst", critEcho: true, frames: 22, trigger: 5 }
];

// @section build_impact_recipes | 生成 197 套受击爆点 2D 模板（配合 3 套精选共 200 套）
function appendImpactRecipes(out) {
  const styles = [
    { key: "sharp", zh: "锐击", palIdx: 0, deriveIdx: 0, traits: ["cross_flare"] },
    { key: "fracture", zh: "裂闪", palIdx: 1, deriveIdx: 1, traits: ["chromatic_split", "pixel_dither"] },
    { key: "crit", zh: "绝杀", palIdx: 2, deriveIdx: 2, traits: ["impact_frame", "cross_flare"] }
  ];
  const critThemes = new Set(["fire", "ice", "lightning", "holy", "physical"]);
  for (let ai = 0; ai < IMPACT_ARCHETYPES.length; ai++) {
    const arch = IMPACT_ARCHETYPES[ai];
    for (const theme of THEMES) {
      const styleLimit = (ai === 0 && critThemes.has(theme.key)) ? 3 : 2; // 8*12*2 + 5 = 197
      for (let si = 0; si < styleLimit; si++) {
        const st = styles[si];
        const id = `tpl_impact_${theme.key}_${arch.key}_${st.key}`;
        const paletteId = theme.palettes[st.palIdx % theme.palettes.length];
        const derive = theme.derives[st.deriveIdx % theme.derives.length];
        const name = `${si === 1 ? theme.zhAlt : theme.zh}${arch.zh}·${st.zh}`;
        const hasEl = Boolean(theme.elementAsset);
        const traitList = arch.impactFrame ? [...new Set(["impact_frame", ...st.traits])] : st.traits;
        const shapeKind = arch.radialRibbon ? "ribbon" : (arch.crossShape ? "custom_shape" : "body");
        const extraLayer = Boolean(arch.ringOverlay || arch.critEcho);
        const nodeCount = 1 + (arch.radialRibbon ? 1 : 0) + (hasEl ? 1 : 0) + traitList.length + (extraLayer ? 2 : 1);
        const playback = { mode: "oneshot", frames: arch.frames, fps: 24 };

        out.push(makeEntry({
          id, name, category: "impact", subtype: arch.subtype,
          elements: [theme.elementTag], paletteId, traits: traitList, shapeKind,
          playback, nodeCount,
          tags: [...theme.tags, arch.en, "impact", "hit", ...(extraLayer ? ["multilayer"] : [])],
          build() {
            const g = createGraphBuilder();
            const seed = fnv1aSeed(id);
            g.addNode("n_pal", "palette", 60, 140, derive ? { assetId: paletteId, derive } : { assetId: paletteId });
            if (hasEl) g.addNode("n_el", "element", 210, 70, { assetId: theme.elementAsset });
            traitList.forEach((tr, k) => {
              g.addNode(`n_tr_${k + 1}`, "trait", 210, 200 + k * 120, { assetId: tr, params: { ...SAFE_TRAIT_PARAMS[tr] } });
            });

            if (arch.radialRibbon) {
              const brushId = theme.brushes[0];
              g.addNode("n_tex", "texture", 60, 40, { assetId: brushId });
              g.addNode("n_rib", "ribbon", 430, 130, {
                name: `${theme.zh}飞星爆`,
                seed, frameStart: 2, frameEnd: 13, peakFrame: 6,
                transform: { radialSymmetry: 6 },
                zSplit: { enabled: false, at: 0.42, backFirst: true },
                geometry: { mode: "center", center: [[64, 64], [74, 54], [86, 48], [96, 46]], width: { start: 0.12, peak: 9.5, end: 0.08, peakAt: 0.4 }, bias: 0.18, flip: false }
              });
              g.wire("n_tex", "n_rib", "texture");
              g.wire("n_pal", "n_rib", "palette");
              if (hasEl) g.wire("n_el", "n_rib", "element");
              traitList.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_rib", "trait"));
            } else if (arch.crossShape) {
              const b0 = theme.brushes[0];
              g.addNode("n_cs", "custom_shape", 430, 130, {
                name: `${theme.zh}十字闪`,
                seed, frameCount: arch.frames,
                curves: [
                  { mode: "bezier", points: [[34, 34], [54, 54], [74, 74], [94, 94]], frameStart: 2, frameEnd: 12, peakFrame: 6, widthPeak: 11, brushId: b0 },
                  { mode: "bezier", points: [[94, 34], [74, 54], [54, 74], [34, 94]], frameStart: 2, frameEnd: 12, peakFrame: 6, widthPeak: 11, brushId: b0 }
                ]
              });
              g.wire("n_pal", "n_cs", "palette");
              if (hasEl) g.wire("n_el", "n_cs", "element");
              traitList.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_cs", "trait"));
            } else {
              g.addNode("n_body", "body", 430, 130, {
                assetId: arch.bodyId,
                seed, frameStart: 0, offsetX: 0, offsetY: 0,
                scale: safeBodyScale(arch.bodyId)
              });
              g.wire("n_pal", "n_body", "palette");
              if (hasEl) g.wire("n_el", "n_body", "element");
              traitList.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_body", "trait"));

              if (arch.ringOverlay) {
                g.addNode("n_ring", "custom_shape", 430, 330, {
                  name: `${theme.zh}震环`,
                  seed: seed + 19,
                  frameCount: arch.frames,
                  blend: "add",
                  opacity: 0.85,
                  curves: [{ mode: "ellipse", cx: 64, cy: 70, rx: 30, ry: 15, frameStart: 3, frameEnd: 14, peakFrame: 7, widthPeak: 7.5, brushId: theme.brushes[0] }]
                });
                g.wire("n_pal", "n_ring", "palette");
              } else if (arch.critEcho) {
                g.addNode("n_echo", "body", 430, 330, {
                  assetId: "hit_burst",
                  seed: seed + 37,
                  frameStart: 0,
                  offsetX: 0,
                  offsetY: 0,
                  scale: 0.82,
                  timeOffset: 3,
                  timeScale: 1.25,
                  blend: "add",
                  opacity: 0.82
                });
                g.wire("n_pal", "n_echo", "palette");
              }
            }

            return wrapVfxFile({
              id, name, category: "impact", subtype: arch.subtype,
              elements: [theme.elementTag], playback,
              anchor: { type: "target", offset: [0, 0], scale: 1 },
              stage: { scene: theme.scene, target: "dummy", zoom: 2, triggerFrame: arch.trigger },
              graph: g.build()
            });
          }
        }));
      }
    }
  }
}

// @section cast_archetypes | 定义 6 套施法聚能与法阵原型
const CAST_ARCHETYPES = [
  { key: "magic_seal", zh: "召唤法阵", en: "Summon Seal", subtype: "法阵", mode: "magic_circle", frames: 32, trigger: 10 },
  { key: "void_gather", zh: "引力聚能", en: "Gravity Gather", subtype: "聚能", mode: "black_hole", frames: 32, trigger: 12 },
  { key: "orbit_ritual", zh: "双环咏唱", en: "Dual Ring Chant", subtype: "咏唱", mode: "orbit_sigil", frames: 32, trigger: 10 },
  { key: "rune_ellipse", zh: "星纹刻阵", en: "Star Rune Array", subtype: "星阵", mode: "rune_ellipse", frames: 26, trigger: 10 },
  { key: "mana_spire", zh: "灵力升腾", en: "Mana Spire", subtype: "聚能", mode: "mana_spire", frames: 30, trigger: 10 },
  { key: "charge_flare", zh: "蓄力耀斑", en: "Charge Flare", subtype: "蓄力", mode: "charge_flare", frames: 26, trigger: 13 }
];

// @section build_cast_recipes | 生成 158 套施法聚能 2D 模板（配合 2 套精选共 160 套）
function appendCastRecipes(out) {
  const styles = [
    { key: "ritual", zh: "秘仪", palIdx: 0, deriveIdx: 0, traits: ["runic_orbit"] },
    { key: "vortex", zh: "汲灵", palIdx: 1, deriveIdx: 1, traits: ["afterimage", "cross_flare"] }
  ];
  for (const arch of CAST_ARCHETYPES) {
    for (const theme of THEMES) {
      for (let si = 0; si < styles.length; si++) {
        const st = styles[si];
        const id = `tpl_cast_${theme.key}_${arch.key}_${st.key}`;
        const paletteId = theme.palettes[st.palIdx % theme.palettes.length];
        const derive = theme.derives[st.deriveIdx % theme.derives.length];
        const name = `${si === 1 ? theme.zhAlt : theme.zh}${arch.zh}·${st.zh}`;
        const hasEl = Boolean(theme.elementAsset);
        const shapeKind = (arch.mode === "rune_ellipse" || arch.mode === "charge_flare") ? "custom_shape" : "body";
        const isDual = arch.mode === "orbit_sigil" || arch.mode === "mana_spire" || arch.mode === "charge_flare";
        const nodeCount = 1 + (hasEl ? 1 : 0) + st.traits.length + (isDual ? 2 : 1);
        const playback = { mode: "oneshot", frames: arch.frames, fps: 24 };

        out.push(makeEntry({
          id, name, category: "cast", subtype: arch.subtype,
          elements: [theme.elementTag], paletteId, traits: st.traits, shapeKind,
          playback, nodeCount,
          tags: [...theme.tags, arch.en, "cast", "ritual", ...(isDual ? ["multilayer"] : [])],
          build() {
            const g = createGraphBuilder();
            const seed = fnv1aSeed(id);
            g.addNode("n_pal", "palette", 60, 140, derive ? { assetId: paletteId, derive } : { assetId: paletteId });
            if (hasEl) g.addNode("n_el", "element", 210, 70, { assetId: theme.elementAsset });
            st.traits.forEach((tr, k) => {
              g.addNode(`n_tr_${k + 1}`, "trait", 210, 200 + k * 120, { assetId: tr, params: { ...SAFE_TRAIT_PARAMS[tr] } });
            });

            if (arch.mode === "magic_circle" || arch.mode === "black_hole") {
              g.addNode("n_body", "body", 440, 140, {
                assetId: arch.mode, seed, frameStart: 0, offsetX: 0, offsetY: 0, scale: safeBodyScale(arch.mode)
              });
              g.wire("n_pal", "n_body", "palette");
              if (hasEl) g.wire("n_el", "n_body", "element");
              st.traits.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_body", "trait"));
            } else if (arch.mode === "orbit_sigil" || arch.mode === "mana_spire") {
              g.addNode("n_body", "body", 440, 110, {
                assetId: "magic_circle", seed, frameStart: 0, offsetX: 0, offsetY: 4, scale: 0.80
              });
              const bRing = theme.brushes[0];
              g.addNode("n_ring", "custom_shape", 440, 320, {
                name: arch.mode === "orbit_sigil" ? `${theme.zh}咏唱双环` : `${theme.zh}灵柱升腾`,
                seed: seed + 17,
                frameCount: arch.frames,
                blend: "add",
                opacity: 0.82,
                curves: arch.mode === "orbit_sigil"
                  ? [
                    { mode: "ellipse", cx: 64, cy: 68, rx: 28, ry: 14, frameStart: 2, frameEnd: 24, peakFrame: 12, widthPeak: 7.5, brushId: bRing }
                  ]
                  : [
                    { mode: "bezier", points: [[52, 96], [56, 72], [58, 48], [62, 28]], frameStart: 2, frameEnd: 22, peakFrame: 11, widthPeak: 8, brushId: bRing },
                    { mode: "bezier", points: [[76, 96], [72, 72], [70, 48], [66, 28]], frameStart: 4, frameEnd: 24, peakFrame: 13, widthPeak: 8, brushId: "rune_ribbon" }
                  ]
              });
              g.wire("n_pal", "n_body", "palette");
              g.wire("n_pal", "n_ring", "palette");
              if (hasEl) g.wire("n_el", "n_body", "element");
              st.traits.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_body", "trait"));
            } else if (arch.mode === "rune_ellipse") {
              const b0 = theme.brushes[0];
              g.addNode("n_cs", "custom_shape", 440, 140, {
                name: `${theme.zh}星纹阵`,
                seed, frameCount: arch.frames,
                transform: { radialSymmetry: si === 0 ? 3 : 4 },
                curves: [
                  { mode: "ellipse", cx: 64, cy: 64, rx: 30, ry: 18, frameStart: 1, frameEnd: 21, peakFrame: 11, widthPeak: 8.5, brushId: b0 },
                  { mode: "ellipse", cx: 64, cy: 64, rx: 20, ry: 20, frameStart: 4, frameEnd: 22, peakFrame: 13, widthPeak: 8.0, brushId: "rune_ribbon" }
                ]
              });
              g.wire("n_pal", "n_cs", "palette");
              if (hasEl) g.wire("n_el", "n_cs", "element");
              st.traits.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_cs", "trait"));
            } else {
              const b0 = theme.brushes[0];
              g.addNode("n_charge", "custom_shape", 440, 110, {
                name: `${theme.zh}聚能光环`,
                seed, frameCount: arch.frames,
                curves: [
                  { mode: "ellipse", cx: 64, cy: 64, rx: 26, ry: 26, frameStart: 1, frameEnd: 14, peakFrame: 8, widthPeak: 8, brushId: b0 }
                ]
              });
              g.addNode("n_hit", "body", 440, 320, {
                assetId: "hit_burst", seed: seed + 23, frameStart: 10, offsetX: 0, offsetY: 0, scale: 0.78, blend: "add"
              });
              g.wire("n_pal", "n_charge", "palette");
              g.wire("n_pal", "n_hit", "palette");
              if (hasEl) g.wire("n_el", "n_hit", "element");
              st.traits.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_hit", "trait"));
            }

            return wrapVfxFile({
              id, name, category: "cast", subtype: arch.subtype,
              elements: [theme.elementTag], playback,
              anchor: { type: "caster", offset: [0, 0], scale: 1 },
              stage: { scene: theme.scene, target: "dummy", zoom: 2, triggerFrame: arch.trigger },
              graph: g.build()
            });
          }
        }));
      }
    }
  }

  // 14 Dual-palette split-tinting arcane convergence specials -> 144 + 14 = 158
  const specials = [
    ...THEMES.map((t, idx) => ({
      key: `dual_${t.key}`,
      zh: `${t.zh}双色秘阵`,
      theme: t,
      palA: t.palettes[0],
      palB: THEMES[(idx + 4) % THEMES.length].palettes[0],
      bodyId: "magic_circle"
    })),
    { key: "grand_cathedral", zh: "大圣堂双辉仪阵", theme: THEMES[4], palA: "elem_holy", palB: "elem_arcane", bodyId: "magic_circle" },
    { key: "grand_abyss", zh: "深渊星蚀仪阵", theme: THEMES[3], palA: "elem_void", palB: "solar_flare", bodyId: "black_hole" }
  ];
  for (const sp of specials) {
    const id = `tpl_cast_${sp.key}_converge`;
    const hasEl = Boolean(sp.theme.elementAsset);
    const elAsset = sp.theme.elementAsset || "arcane";
    const effElements = [hasEl ? sp.theme.elementTag : "arcane"];
    const nodeCount = 5;
    const playback = { mode: "oneshot", frames: 32, fps: 24 };
    out.push(makeEntry({
      id, name: sp.zh, category: "cast", subtype: "双色法阵",
      elements: effElements, paletteId: sp.palA, traits: ["runic_orbit"], shapeKind: "body",
      playback, nodeCount,
      tags: [...sp.theme.tags, "dual_palette", "cast", "ritual", sp.palB],
      build() {
        const g = createGraphBuilder();
        const seed = fnv1aSeed(id);
        g.addNode("n_pal_body", "palette", 50, 90, { assetId: sp.palA });
        g.addNode("n_pal_el", "palette", 50, 240, { assetId: sp.palB });
        g.addNode("n_el", "element", 220, 240, { assetId: elAsset });
        g.addNode("n_tr", "trait", 220, 370, { assetId: "runic_orbit", params: { ...SAFE_TRAIT_PARAMS.runic_orbit } });
        g.addNode("n_body", "body", 450, 170, {
          assetId: sp.bodyId, seed, frameStart: 0, offsetX: 0, offsetY: 0, scale: safeBodyScale(sp.bodyId)
        });
        g.wire("n_pal_body", "n_body", "palette");
        g.wire("n_pal_el", "n_el", "palette");
        g.wire("n_el", "n_body", "element");
        g.wire("n_tr", "n_body", "trait");
        return wrapVfxFile({
          id, name: sp.zh, category: "cast", subtype: "双色法阵",
          elements: effElements, playback,
          anchor: { type: "caster", offset: [0, 0], scale: 1 },
          stage: { scene: sp.theme.scene, target: "dummy", zoom: 2, triggerFrame: 12 },
          graph: g.build()
        });
      }
    }));
  }
}

// @section status_archetypes | 定义 8 套数学无缝循环状态原型（零首尾跳变）
const STATUS_ARCHETYPES = [
  { key: "shield_ward", zh: "守护晶盾", en: "Aegis Ward", subtype: "护盾", layers: [{ pattern: "shield", count: 14, radius: 24, squash: 0.85, cycles: 1, size: 2.3, center: [64, 68] }] },
  { key: "orbit_ring", zh: "星轨护环", en: "Orbit Satellites", subtype: "环绕", layers: [{ pattern: "orbit", count: 14, radius: 26, squash: 0.44, cycles: 1, size: 2.5, center: [64, 72] }] },
  {
    key: "rise_dot", zh: "持续侵蚀", en: "Rising Aura DoT", subtype: "持续",
    layers: [
      { pattern: "shield", count: 10, radius: 22, squash: 0.78, cycles: 1, size: 2.2, center: [64, 70], opacity: 0.68 },
      { pattern: "rise", count: 16, radius: 22, squash: 0.72, cycles: 1, size: 2.3, center: [64, 70] }
    ]
  },
  {
    key: "heal_motes", zh: "生机愈合", en: "Regen Motes", subtype: "愈合",
    layers: [
      { pattern: "shield", count: 10, radius: 23, squash: 0.82, cycles: 1, size: 2.2, center: [64, 68], opacity: 0.72 },
      { pattern: "heal", count: 16, radius: 24, squash: 0.78, cycles: 1, size: 2.3, center: [64, 68] }
    ]
  },
  {
    key: "frost_tri", zh: "三层凝结环", en: "Tri Layer Aura", subtype: "结界",
    layers: [
      { pattern: "orbit", count: 10, radius: 28, squash: 0.36, cycles: 1, size: 2.2, center: [64, 82] },
      { pattern: "shield", count: 10, radius: 24, squash: 0.82, cycles: 1, size: 2.2, center: [64, 68], opacity: 0.82 },
      { pattern: "frost", count: 10, radius: 22, squash: 0.72, cycles: 1, size: 2.4, center: [64, 66] }
    ]
  },
  {
    key: "berserk_aura", zh: "狂怒气场", en: "Berserk Flame Aura", subtype: "增益",
    layers: [
      { pattern: "orbit", count: 14, radius: 26, squash: 0.42, cycles: 1, size: 2.4, center: [64, 76] },
      { pattern: "rise", count: 14, radius: 20, squash: 0.74, cycles: 1, size: 2.3, center: [64, 68], blend: "add", opacity: 0.85 }
    ]
  },
  {
    key: "runic_ward", zh: "符文结界盾", en: "Runic Ward Shield", subtype: "符文盾",
    forceTrait: "runic_orbit",
    layers: [{ pattern: "shield", count: 14, radius: 24, squash: 0.86, cycles: 1, size: 2.3, center: [64, 68] }]
  },
  {
    key: "crown_sym", zh: "四象圣冠环", en: "Quad Symmetry Crown", subtype: "圣冠",
    layers: [
      { pattern: "orbit", count: 10, radius: 25, squash: 0.45, cycles: 1, size: 2.3, center: [64, 70], transform: { radialSymmetry: 4 } },
      { pattern: "heal", count: 12, radius: 20, squash: 0.76, cycles: 1, size: 2.1, center: [64, 66], opacity: 0.78 }
    ]
  }
];

// @section build_status_recipes | 生成 197 套无缝循环状态 2D 模板（配合 3 套精选共 200 套）
function appendStatusRecipes(out) {
  const styles = [
    { key: "steady", zh: "常驻", palIdx: 0, deriveIdx: 0, traits: [] },
    { key: "pulse", zh: "脉动", palIdx: 1, deriveIdx: 1, traits: ["runic_orbit"] },
    { key: "royal", zh: "御印", palIdx: 2, deriveIdx: 2, traits: ["cross_flare"] }
  ];
  const royalThemes = new Set(["fire", "ice", "lightning", "holy", "arcane"]);
  for (let ai = 0; ai < STATUS_ARCHETYPES.length; ai++) {
    const arch = STATUS_ARCHETYPES[ai];
    for (const theme of THEMES) {
      const styleLimit = (ai === 0 && royalThemes.has(theme.key)) ? 3 : 2; // 8*12*2 + 5 = 197
      for (let si = 0; si < styleLimit; si++) {
        const st = styles[si];
        const id = `tpl_status_${theme.key}_${arch.key}_${st.key}`;
        const paletteId = theme.palettes[st.palIdx % theme.palettes.length];
        const derive = theme.derives[st.deriveIdx % theme.derives.length];
        const name = `${si === 1 ? theme.zhAlt : theme.zh}${arch.zh}·${st.zh}`;
        const hasEl = Boolean(theme.elementAsset);
        const traitList = arch.forceTrait ? [...new Set([arch.forceTrait, ...st.traits])] : st.traits;
        const nodeCount = 1 + (hasEl ? 1 : 0) + traitList.length + arch.layers.length;
        const playback = { mode: "loop", frames: 24, fps: 24 };

        out.push(makeEntry({
          id, name, category: "status", subtype: arch.subtype,
          elements: [theme.elementTag], paletteId, traits: traitList, shapeKind: "emitter",
          playback, nodeCount,
          tags: [...theme.tags, arch.en, "status", "loop", "seamless", ...(arch.layers.length > 1 ? ["multilayer"] : [])],
          build() {
            const g = createGraphBuilder();
            const seed = fnv1aSeed(id);
            g.addNode("n_pal", "palette", 60, 140, derive ? { assetId: paletteId, derive } : { assetId: paletteId });
            if (hasEl) g.addNode("n_el", "element", 210, 70, { assetId: theme.elementAsset });
            traitList.forEach((tr, k) => {
              g.addNode(`n_tr_${k + 1}`, "trait", 210, 200 + k * 120, { assetId: tr, params: { ...SAFE_TRAIT_PARAMS[tr] } });
            });
            arch.layers.forEach((L, li) => {
              const nid = `n_emit_${li + 1}`;
              g.addNode(nid, "emitter", 440, 80 + li * 180, {
                name: `${theme.zh}${arch.zh}${li + 1}`,
                pattern: L.pattern,
                count: L.count,
                radius: L.radius,
                squash: L.squash,
                cycles: L.cycles,
                size: L.size,
                center: [...L.center],
                seed: seed + li * 17,
                seamlessLoop: true,
                ...(L.blend ? { blend: L.blend } : {}),
                ...(L.opacity !== undefined ? { opacity: L.opacity } : {}),
                ...(L.transform ? { transform: { ...L.transform } } : {})
              });
              g.wire("n_pal", nid, "palette");
              if (hasEl && li === arch.layers.length - 1) g.wire("n_el", nid, "element");
              if (li === 0) traitList.forEach((_, k) => g.wire(`n_tr_${k + 1}`, nid, "trait"));
            });
            return wrapVfxFile({
              id, name, category: "status", subtype: arch.subtype,
              elements: [theme.elementTag], playback,
              anchor: { type: "body", offset: [0, 0], scale: 1 },
              stage: { scene: theme.scene, target: "dummy", zoom: 2, triggerFrame: 0 },
              graph: g.build()
            });
          }
        }));
      }
    }
  }
}

// @section movement_archetypes | 定义 5 套位移与冲刺残影原型
const MOVEMENT_ARCHETYPES = [
  { key: "dash_streak", zh: "极速冲刺", en: "Dash Streak", subtype: "冲刺", kind: "ribbon", frames: 20, trigger: 7, geom: { mode: "center", center: [[22, 68], [50, 62], [80, 60], [104, 64]], width: { start: 0.08, peak: 10.5, end: 0.08, peakAt: 0.45 }, bias: 0.16, flip: false } },
  { key: "blink_flash", zh: "瞬步闪现", en: "Blink Warp", subtype: "瞬步", kind: "ribbon", frames: 20, trigger: 9, withHit: true, geom: { mode: "center", center: [[24, 72], [52, 54], [76, 54], [96, 66]], width: { start: 0.06, peak: 9.5, end: 0.12, peakAt: 0.65 }, bias: 0.2, flip: false } },
  { key: "spiral_leap", zh: "旋跃腾空", en: "Spiral Leap", subtype: "腾跃", kind: "ribbon", frames: 22, trigger: 8, geom: { mode: "center", center: [[32, 102], [86, 84], [38, 46], [82, 26]], width: { start: 0.08, peak: 10, end: 0.1, peakAt: 0.5 }, bias: 0.22, flip: true } },
  { key: "shadow_twin", zh: "影步双掠", en: "Shadow Twin Step", subtype: "影步", kind: "ribbon", frames: 20, trigger: 8, transform: { mirrorX: true }, geom: { mode: "center", center: [[66, 86], [76, 62], [88, 44], [102, 34]], width: { start: 0.08, peak: 9.5, end: 0.08, peakAt: 0.48 }, bias: 0.2, flip: false } },
  { key: "ground_slide", zh: "滑步疾行", en: "Ground Slide", subtype: "滑步", kind: "custom_shape", frames: 20, trigger: 7 }
];

// @section build_movement_recipes | 生成 119 套位移残影 2D 模板（配合 1 套精选共 120 套）
function appendMovementRecipes(out) {
  const styles = [
    { key: "trail", zh: "残影", palIdx: 0, deriveIdx: 0, traits: ["afterimage", "speed_lines"] },
    { key: "glitch", zh: "折跃", palIdx: 1, deriveIdx: 1, traits: ["glitch_tear", "chromatic_split"] }
  ];
  for (const arch of MOVEMENT_ARCHETYPES) {
    for (const theme of THEMES) {
      for (let si = 0; si < styles.length; si++) {
        // Skip 1 closest slot to curated movement_dash so total movement = 1 + 119 = 120
        if (arch.key === "dash_streak" && theme.key === "physical" && si === 0) continue;
        const st = styles[si];
        const id = `tpl_move_${theme.key}_${arch.key}_${st.key}`;
        const paletteId = theme.palettes[st.palIdx % theme.palettes.length];
        const brushId = theme.brushes[si % theme.brushes.length];
        const derive = theme.derives[st.deriveIdx % theme.derives.length];
        const name = `${si === 1 ? theme.zhAlt : theme.zh}${arch.zh}·${st.zh}`;
        const hasEl = Boolean(theme.elementAsset);
        const layerCount = arch.withHit ? 2 : 1;
        const nodeCount = 1 + (arch.kind === "ribbon" ? 1 : 0) + (hasEl ? 1 : 0) + st.traits.length + layerCount;
        const playback = { mode: "oneshot", frames: arch.frames, fps: 24 };

        out.push(makeEntry({
          id, name, category: "movement", subtype: arch.subtype,
          elements: [theme.elementTag], paletteId, traits: st.traits, shapeKind: arch.kind,
          playback, nodeCount,
          tags: [...theme.tags, arch.en, "movement", "dash", ...(arch.transform ? ["symmetry"] : [])],
          build() {
            const g = createGraphBuilder();
            const seed = fnv1aSeed(id);
            g.addNode("n_pal", "palette", 60, 170, derive ? { assetId: paletteId, derive } : { assetId: paletteId });
            if (hasEl) g.addNode("n_el", "element", 210, 80, { assetId: theme.elementAsset });
            st.traits.forEach((tr, k) => {
              g.addNode(`n_tr_${k + 1}`, "trait", 210, 200 + k * 120, { assetId: tr, params: { ...SAFE_TRAIT_PARAMS[tr] } });
            });
            if (arch.kind === "ribbon") {
              g.addNode("n_tex", "texture", 60, 50, { assetId: brushId });
              g.addNode("n_rib", "ribbon", 430, 130, {
                name: `${theme.zh}${arch.zh}`,
                seed, frameStart: 3, frameEnd: 13, peakFrame: 7,
                zSplit: { enabled: false, at: 0.42, backFirst: true },
                geometry: structuredClone(arch.geom),
                ...(arch.transform ? { transform: { ...arch.transform } } : {})
              });
              g.wire("n_tex", "n_rib", "texture");
              g.wire("n_pal", "n_rib", "palette");
              if (hasEl) g.wire("n_el", "n_rib", "element");
              st.traits.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_rib", "trait"));

              if (arch.withHit) {
                g.addNode("n_hit", "body", 430, 330, { assetId: "hit_burst", seed: seed + 23, frameStart: 8, offsetX: 24, offsetY: 0, scale: 0.70, blend: "add" });
                g.wire("n_pal", "n_hit", "palette");
              }
            } else {
              g.addNode("n_cs", "custom_shape", 430, 130, {
                name: `${theme.zh}疾滑轨`,
                seed, frameCount: arch.frames,
                curves: [
                  { mode: "bezier", points: [[22, 86], [52, 84], [80, 82], [104, 80]], frameStart: 2, frameEnd: 13, peakFrame: 7, widthPeak: 9, brushId },
                  { mode: "bezier", points: [[26, 74], [54, 72], [80, 70], [100, 68]], frameStart: 4, frameEnd: 15, peakFrame: 9, widthPeak: 7.5, brushId: "wind_vortex" }
                ]
              });
              g.wire("n_pal", "n_cs", "palette");
              if (hasEl) g.wire("n_el", "n_cs", "element");
              st.traits.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_cs", "trait"));
            }
            return wrapVfxFile({
              id, name, category: "movement", subtype: arch.subtype,
              elements: [theme.elementTag], playback,
              anchor: { type: "body", offset: [0, 0], scale: 1 },
              stage: { scene: theme.scene, target: "dummy", zoom: 2, triggerFrame: arch.trigger },
              graph: g.build()
            });
          }
        }));
      }
    }
  }
}

// @section ambient_archetypes | 定义 5 套环境循环粒子原型（多层无缝循环）
const AMBIENT_ARCHETYPES = [
  {
    key: "drifting_spores", zh: "浮游微尘", en: "Drifting Spores", subtype: "微尘",
    layers: [
      { pattern: "shield", count: 10, radius: 24, squash: 0.76, cycles: 1, size: 2.2, center: [64, 70], opacity: 0.72 },
      { pattern: "rise", count: 16, radius: 26, squash: 0.72, cycles: 1, size: 2.2, center: [64, 74] }
    ]
  },
  {
    key: "crystal_mist", zh: "凝霜雾尘", en: "Crystal Mist", subtype: "晶雾",
    layers: [
      { pattern: "shield", count: 10, radius: 23, squash: 0.80, cycles: 1, size: 2.2, center: [64, 68], opacity: 0.75 },
      { pattern: "orbit", count: 12, radius: 26, squash: 0.44, cycles: 1, size: 2.3, center: [64, 76] },
      { pattern: "frost", count: 10, radius: 22, squash: 0.72, cycles: 1, size: 2.3, center: [64, 64], opacity: 0.85 }
    ]
  },
  {
    key: "sacred_curtain", zh: "光尘幕帘", en: "Sacred Dust Curtain", subtype: "光尘",
    layers: [
      { pattern: "shield", count: 10, radius: 24, squash: 0.82, cycles: 1, size: 2.2, center: [64, 68], opacity: 0.74 },
      { pattern: "heal", count: 14, radius: 26, squash: 0.76, cycles: 1, size: 2.2, center: [64, 68] },
      { pattern: "rise", count: 12, radius: 22, squash: 0.70, cycles: 1, size: 2.1, center: [64, 72], blend: "add", opacity: 0.78 }
    ]
  },
  {
    key: "leyline_ring", zh: "地脉环阵", en: "Leyline Ground Ring", subtype: "地脉",
    forceTrait: "runic_orbit",
    layers: [
      { pattern: "orbit", count: 14, radius: 28, squash: 0.34, cycles: 1, size: 2.3, center: [64, 82] },
      { pattern: "shield", count: 10, radius: 22, squash: 0.76, cycles: 1, size: 2.1, center: [64, 68], opacity: 0.76 }
    ]
  },
  {
    key: "vortex_drift", zh: "涡流雾环", en: "Vortex Mist Drift", subtype: "涡流",
    layers: [
      { pattern: "orbit", count: 12, radius: 25, squash: 0.52, cycles: 2, size: 2.2, center: [64, 68] },
      { pattern: "shield", count: 10, radius: 20, squash: 0.84, cycles: 1, size: 2.1, center: [64, 66], opacity: 0.74 }
    ]
  }
];

// @section build_ambient_recipes | 生成 120 套环境循环 2D 模板
function appendAmbientRecipes(out) {
  const styles = [
    { key: "calm", zh: "静谧", palIdx: 0, deriveIdx: 0, traits: [] },
    { key: "shimmer", zh: "微澜", palIdx: 2, deriveIdx: 1, traits: ["pixel_dither"] }
  ];
  for (const arch of AMBIENT_ARCHETYPES) {
    for (const theme of THEMES) {
      for (let si = 0; si < styles.length; si++) {
        const st = styles[si];
        const id = `tpl_ambient_${theme.key}_${arch.key}_${st.key}`;
        const paletteId = theme.palettes[st.palIdx % theme.palettes.length];
        const derive = theme.derives[st.deriveIdx % theme.derives.length];
        const name = `${si === 1 ? theme.zhAlt : theme.zh}${arch.zh}·${st.zh}`;
        const hasEl = Boolean(theme.elementAsset);
        const traitList = arch.forceTrait ? [...new Set([arch.forceTrait, ...st.traits])] : st.traits;
        const nodeCount = 1 + (hasEl ? 1 : 0) + traitList.length + arch.layers.length;
        const playback = { mode: "loop", frames: 24, fps: 24 };

        out.push(makeEntry({
          id, name, category: "ambient", subtype: arch.subtype,
          elements: [theme.elementTag], paletteId, traits: traitList, shapeKind: "emitter",
          playback, nodeCount,
          tags: [...theme.tags, arch.en, "ambient", "loop", "seamless", "multilayer"],
          build() {
            const g = createGraphBuilder();
            const seed = fnv1aSeed(id);
            g.addNode("n_pal", "palette", 60, 140, derive ? { assetId: paletteId, derive } : { assetId: paletteId });
            if (hasEl) g.addNode("n_el", "element", 210, 70, { assetId: theme.elementAsset });
            traitList.forEach((tr, k) => {
              g.addNode(`n_tr_${k + 1}`, "trait", 210, 200 + k * 120, { assetId: tr, params: { ...SAFE_TRAIT_PARAMS[tr] } });
            });
            arch.layers.forEach((L, li) => {
              const nid = `n_amb_${li + 1}`;
              g.addNode(nid, "emitter", 440, 80 + li * 190, {
                name: `${theme.zh}${arch.zh}${li + 1}`,
                pattern: L.pattern, count: L.count, radius: L.radius, squash: L.squash,
                cycles: L.cycles, size: L.size, center: [...L.center],
                seed: seed + li * 23, seamlessLoop: true,
                ...(L.blend ? { blend: L.blend } : {}),
                ...(L.opacity !== undefined ? { opacity: L.opacity } : {})
              });
              g.wire("n_pal", nid, "palette");
              if (hasEl && li === 0) g.wire("n_el", nid, "element");
              if (li === 0) traitList.forEach((_, k) => g.wire(`n_tr_${k + 1}`, nid, "trait"));
            });
            return wrapVfxFile({
              id, name, category: "ambient", subtype: arch.subtype,
              elements: [theme.elementTag], playback,
              anchor: { type: "ground", offset: [0, 0], scale: 1 },
              stage: { scene: theme.scene, target: "dummy", zoom: 2, triggerFrame: 0 },
              graph: g.build()
            });
          }
        }));
      }
    }
  }
}

// @section environmental_archetypes | 定义 4 套地形天象灾害原型
const ENV_ARCHETYPES = [
  { key: "fissure_burst", zh: "地裂喷涌", en: "Ground Fissure Eruption", subtype: "地裂", bodyId: "meteor_strike", emitPattern: "rise", frames: 30, trigger: 8 },
  { key: "cyclone_gale", zh: "飓风席卷", en: "Tempest Cyclone", subtype: "飓风", bodyId: "tornado_vortex", emitPattern: "orbit", frames: 32, trigger: 7 },
  { key: "sky_judgment", zh: "天罚落雷柱", en: "Sky Strike Pillar", subtype: "天象", bodyId: "holy_pillar", beamOverlay: true, frames: 32, trigger: 8 },
  { key: "tide_surge", zh: "涌潮冲击", en: "Surging Tide Wave", subtype: "涌潮", waveRibbon: true, emitPattern: "rise", frames: 24, trigger: 9 }
];

// @section build_environmental_recipes | 生成 96 套地形天象 2D 模板
function appendEnvironmentalRecipes(out) {
  const styles = [
    { key: "surge", zh: "激涌", palIdx: 0, deriveIdx: 0, traits: ["heat_shimmer"] },
    { key: "cataclysm", zh: "灾变", palIdx: 1, deriveIdx: 1, traits: ["fbm_erosion", "cross_flare"] }
  ];
  for (const arch of ENV_ARCHETYPES) {
    for (const theme of THEMES) {
      for (let si = 0; si < styles.length; si++) {
        const st = styles[si];
        const id = `tpl_env_${theme.key}_${arch.key}_${st.key}`;
        const paletteId = theme.palettes[st.palIdx % theme.palettes.length];
        const derive = theme.derives[st.deriveIdx % theme.derives.length];
        const name = `${si === 1 ? theme.zhAlt : theme.zh}${arch.zh}·${st.zh}`;
        const hasEl = Boolean(theme.elementAsset);
        const shapeKind = arch.waveRibbon ? "ribbon" : "body";
        const nodeCount = 1 + (arch.waveRibbon ? 1 : 0) + (hasEl ? 1 : 0) + st.traits.length + 2;
        const playback = { mode: "oneshot", frames: arch.frames, fps: 24 };

        out.push(makeEntry({
          id, name, category: "environmental", subtype: arch.subtype,
          elements: [theme.elementTag], paletteId, traits: st.traits, shapeKind,
          playback, nodeCount,
          tags: [...theme.tags, arch.en, "environmental", "hazard", "multilayer"],
          build() {
            const g = createGraphBuilder();
            const seed = fnv1aSeed(id);
            g.addNode("n_pal", "palette", 60, 150, derive ? { assetId: paletteId, derive } : { assetId: paletteId });
            if (hasEl) g.addNode("n_el", "element", 210, 70, { assetId: theme.elementAsset });
            st.traits.forEach((tr, k) => {
              g.addNode(`n_tr_${k + 1}`, "trait", 210, 200 + k * 120, { assetId: tr, params: { ...SAFE_TRAIT_PARAMS[tr] } });
            });
            if (arch.waveRibbon) {
              const brushId = theme.brushes[si % theme.brushes.length];
              g.addNode("n_tex", "texture", 60, 40, { assetId: brushId });
              g.addNode("n_wave", "ribbon", 440, 110, {
                name: `${theme.zh}涌潮`,
                seed, frameStart: 2, frameEnd: 17, peakFrame: 9,
                zSplit: { enabled: false, at: 0.42, backFirst: true },
                geometry: { mode: "center", center: [[22, 86], [48, 50], [82, 52], [104, 84]], width: { start: 0.1, peak: 13, end: 0.12, peakAt: 0.5 }, bias: 0.22, flip: false }
              });
              g.wire("n_tex", "n_wave", "texture");
              g.wire("n_pal", "n_wave", "palette");
              if (hasEl) g.wire("n_el", "n_wave", "element");
              st.traits.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_wave", "trait"));
            } else {
              g.addNode("n_body", "body", 440, 110, {
                assetId: arch.bodyId, seed, frameStart: 0, offsetX: 0, offsetY: 0, scale: safeBodyScale(arch.bodyId)
              });
              g.wire("n_pal", "n_body", "palette");
              if (hasEl) g.wire("n_el", "n_body", "element");
              st.traits.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_body", "trait"));
            }

            if (arch.beamOverlay) {
              g.addNode("n_beam", "beam", 440, 320, {
                name: `${theme.zh}落雷光芯`,
                start: [64, 28], end: [64, 98], width: 8, frameStart: 2,
                chargeFrames: 3, holdFrames: 9, fadeFrames: 5, jagged: 0.22, pulseFreq: 2.6, endFlare: true,
                seed: seed + 17, blend: "add", opacity: 0.85
              });
              g.wire("n_pal", "n_beam", "palette");
            } else {
              g.addNode("n_shock", "custom_shape", 440, 320, {
                name: `${theme.zh}地表余波`,
                seed: seed + 29,
                frameCount: arch.frames,
                blend: "add",
                opacity: 0.78,
                curves: [
                  { mode: "ellipse", cx: 64, cy: 82, rx: 30, ry: 12, frameStart: 4, frameEnd: 20, peakFrame: 10, widthPeak: 7.5, brushId: theme.brushes[0] }
                ]
              });
              g.wire("n_pal", "n_shock", "palette");
            }

            return wrapVfxFile({
              id, name, category: "environmental", subtype: arch.subtype,
              elements: [theme.elementTag], playback,
              anchor: { type: "ground", offset: [0, 0], scale: 1 },
              stage: { scene: theme.scene, target: "dummy", zoom: 2, triggerFrame: arch.trigger },
              graph: g.build()
            });
          }
        }));
      }
    }
  }
}

// @section ultimate_archetypes | 定义 9 套终极奥义多图层编排原型
const ULTIMATE_ARCHETYPES = [
  { key: "thunder_dragon", zh: "九霄降龙破", en: "Heavenly Dragon Descent", subtype: "终极奥义", bodyId: "heavenly_thunder_dragon", prelude: "magic_circle", traits: ["cross_flare", "chromatic_split"], frames: 42, trigger: 16 },
  { key: "sword_array", zh: "万剑归宗阵", en: "Celestial Sword Array", subtype: "剑阵奥义", bodyId: "celestial_sword_array", prelude: "ribbon", traits: ["afterimage", "cross_flare"], frames: 48, trigger: 18 },
  { key: "dragon_cleave", zh: "龙炎裂天破", en: "Dragon Flame Cleave", subtype: "裂天奥义", bodyId: "dragon_flame_cleave", prelude: "magic_circle", traits: ["heat_shimmer", "cross_flare"], frames: 38, trigger: 14 },
  { key: "inferno_array", zh: "狱炎崩界阵", en: "Inferno Domain Collapse", subtype: "领域奥义", bodyId: "dragon_flame_cleave_pro", prelude: "cross_flash", traits: ["fbm_erosion", "chromatic_split"], frames: 40, trigger: 15 },
  { key: "eclipse_collapse", zh: "终焉天蚀崩", en: "Singularity Eclipse", subtype: "终焉奥义", bodyId: "singularity_eclipse", prelude: "magic_circle", traits: ["runic_orbit", "chromatic_split"], frames: 42, trigger: 16 },
  { key: "dim_sever", zh: "次元断界斩", en: "Dimensional Sever", subtype: "断界奥义", bodyId: "dimensional_slash", prelude: "mirror_echo", traits: ["impact_frame", "chromatic_split"], frames: 36, trigger: 14 },
  { key: "meteor_cataclysm", zh: "星陨灭世劫", en: "Meteor Cataclysm", subtype: "天劫奥义", bodyId: "meteor_strike", prelude: "magic_circle", traits: ["heat_shimmer", "cross_flare"], frames: 36, trigger: 14 },
  { key: "divine_pillar", zh: "神罚圣裁柱", en: "Divine Judgment Pillar", subtype: "神罚奥义", bodyId: "holy_pillar", prelude: "magic_circle", traits: ["cross_flare", "runic_orbit"], frames: 36, trigger: 12 },
  { key: "cataclysm_nova", zh: "双核湮灭爆", en: "Twin Core Cataclysm", subtype: "湮灭奥义", bodyId: "nuclear_plume", prelude: "cross_flash", traits: ["impact_frame", "heat_shimmer"], frames: 38, trigger: 10 }
];

// @section build_ultimate_recipes | 生成 116 套终极奥义 2D 模板（108 主题奥义 + 8 双元素融合奥义）
function appendUltimateRecipes(out) {
  for (let ai = 0; ai < ULTIMATE_ARCHETYPES.length; ai++) {
    const arch = ULTIMATE_ARCHETYPES[ai];
    for (let ti = 0; ti < THEMES.length; ti++) {
      const theme = THEMES[ti];
      const id = `tpl_ult_${theme.key}_${arch.key}`;
      const paletteId = theme.palettes[ai % theme.palettes.length];
      const derive = (ai % 3 === 2) ? theme.derives[1] : null;
      const name = `${ai % 2 === 1 ? theme.zhAlt : theme.zh}·${arch.zh}`;
      const hasEl = Boolean(theme.elementAsset);
      const extraTex = arch.prelude === "ribbon" ? 1 : 0;
      const nodeCount = 1 + extraTex + (hasEl ? 1 : 0) + arch.traits.length + 2;
      const playback = { mode: "oneshot", frames: arch.frames, fps: 24 };
      const shapeKind = arch.prelude === "ribbon"
        ? "ribbon"
        : (arch.prelude === "cross_flash" ? "custom_shape" : "body");

      out.push(makeEntry({
        id, name, category: "ultimate", subtype: arch.subtype,
        elements: [theme.elementTag], paletteId, traits: arch.traits, shapeKind,
        playback, nodeCount,
        tags: [...theme.tags, arch.en, "ultimate", "boss", "multilayer", "body", arch.bodyId],
        build() {
          const g = createGraphBuilder();
          const seed = fnv1aSeed(id);
          g.addNode("n_pal", "palette", 60, 150, derive ? { assetId: paletteId, derive } : { assetId: paletteId });
          if (hasEl) g.addNode("n_el", "element", 210, 70, { assetId: theme.elementAsset });
          arch.traits.forEach((tr, k) => {
            g.addNode(`n_tr_${k + 1}`, "trait", 210, 200 + k * 120, { assetId: tr, params: { ...SAFE_TRAIT_PARAMS[tr] } });
          });

          if (arch.prelude === "magic_circle") {
            g.addNode("n_pre", "body", 440, 70, { assetId: "magic_circle", seed: seed + 11, frameStart: 0, offsetX: 0, offsetY: 6, scale: 0.78, opacity: 0.85 });
            g.wire("n_pal", "n_pre", "palette");
          } else if (arch.prelude === "ribbon") {
            g.addNode("n_tex", "texture", 60, 40, { assetId: theme.brushes[0] });
            g.addNode("n_pre", "ribbon", 440, 70, {
              name: `${theme.zh}起手弧光`,
              seed: seed + 11, frameStart: 1, frameEnd: 11, peakFrame: 6,
              zSplit: { enabled: false, at: 0.42, backFirst: true },
              geometry: { mode: "center", center: [[94, 92], [88, 30], [36, 26], [28, 78]], width: { start: 0.08, peak: 11, end: 0.1, peakAt: 0.5 }, bias: 0.24, flip: true }
            });
            g.wire("n_tex", "n_pre", "texture");
            g.wire("n_pal", "n_pre", "palette");
          } else if (arch.prelude === "emitter_rise") {
            g.addNode("n_pre", "emitter", 440, 70, {
              name: `${theme.zh}狱炎升腾`,
              pattern: "rise", count: 14, radius: 24, squash: 0.74, cycles: 1, size: 2.2, center: [64, 72], seed: seed + 11, opacity: 0.82
            });
            g.wire("n_pal", "n_pre", "palette");
          } else if (arch.prelude === "cross_flash") {
            g.addNode("n_pre", "custom_shape", 440, 70, {
              name: `${theme.zh}引爆十字`,
              seed: seed + 11, frameCount: arch.frames,
              curves: [
                { mode: "bezier", points: [[34, 34], [54, 54], [74, 74], [94, 94]], frameStart: 1, frameEnd: 11, peakFrame: 6, widthPeak: 9.5, brushId: theme.brushes[0] },
                { mode: "bezier", points: [[94, 34], [74, 54], [54, 74], [34, 94]], frameStart: 1, frameEnd: 11, peakFrame: 6, widthPeak: 9.5, brushId: theme.brushes[0] }
              ]
            });
            g.wire("n_pal", "n_pre", "palette");
          } else {
            g.addNode("n_pre", "body", 440, 70, {
              assetId: "dimensional_slash", seed: seed + 11, frameStart: 0, offsetX: 0, offsetY: 0, scale: 0.80,
              transform: { mirrorX: true }, opacity: 0.78
            });
            g.wire("n_pal", "n_pre", "palette");
          }

          g.addNode("n_apex", "body", 440, 280, {
            assetId: arch.bodyId,
            seed,
            frameStart: 3,
            offsetX: 0,
            offsetY: 0,
            scale: safeBodyScale(arch.bodyId),
            blend: "max"
          });
          g.wire("n_pal", "n_apex", "palette");
          if (hasEl) g.wire("n_el", "n_apex", "element");
          arch.traits.forEach((_, k) => g.wire(`n_tr_${k + 1}`, "n_apex", "trait"));

          return wrapVfxFile({
            id, name, category: "ultimate", subtype: arch.subtype,
            elements: [theme.elementTag], playback,
            anchor: { type: "ground", offset: [0, 0], scale: 1 },
            stage: { scene: theme.scene, target: "dummy", zoom: 2, triggerFrame: arch.trigger },
            graph: g.build()
          });
        }
      }));
    }
  }

  // 8 Dual-element legendary fusion ultimates -> 108 + 8 = 116
  const fusions = [
    { key: "frostfire_cataclysm", name: "冰火劫界·双极终焉", els: ["fire", "ice"], palA: "elem_fire", palB: "elem_ice", elAsset: "ice", bodyA: "dragon_flame_cleave_pro", bodyB: "ice_shatter", scene: "dark" },
    { key: "thunder_abyss_break", name: "雷渊破晓·九霄天蚀", els: ["lightning", "dark"], palA: "elem_thunder", palB: "elem_void", elAsset: "void", bodyA: "heavenly_thunder_dragon", bodyB: "singularity_eclipse", scene: "dark" },
    { key: "eclipse_judgment", name: "光暗终焉·圣蚀裁界", els: ["holy", "dark"], palA: "elem_holy", palB: "elem_void", elAsset: "holy", bodyA: "singularity_eclipse", bodyB: "holy_pillar", scene: "cathedral" },
    { key: "magma_meteor_doom", name: "熔岩灭世·陨星裂界", els: ["fire", "earth"], palA: "solar_flare", palB: "elem_earth", elAsset: "earth", bodyA: "meteor_strike", bodyB: "nuclear_plume", scene: "dungeon" },
    { key: "gale_thunder_array", name: "风雷万剑·太虚迅雷阵", els: ["wind", "lightning"], palA: "elem_wind", palB: "cyber_neon", elAsset: "thunder", bodyA: "celestial_sword_array", bodyB: "tornado_vortex", scene: "plains" },
    { key: "crimson_void_sever", name: "血蚀崩域·猩红次元斩", els: ["blood", "dark"], palA: "elem_blood", palB: "obsidian_gold", elAsset: "blood", bodyA: "dimensional_slash", bodyB: "black_hole", scene: "dungeon" },
    { key: "glacial_tide_sanctum", name: "沧溟玄冰·潮汐圣柱", els: ["water", "ice"], palA: "elem_water", palB: "elem_ice", elAsset: "water", bodyA: "holy_pillar", bodyB: "magic_circle", scene: "plains" },
    { key: "astral_holy_judgment", name: "星辉圣裁·奥术万剑归宗", els: ["arcane", "holy"], palA: "elem_arcane", palB: "elem_holy", elAsset: "arcane", bodyA: "celestial_sword_array", bodyB: "magic_circle", scene: "cathedral" }
  ];
  for (const fu of fusions) {
    const id = `tpl_ult_fusion_${fu.key}`;
    const playback = { mode: "oneshot", frames: 48, fps: 24 };
    out.push(makeEntry({
      id, name: fu.name, category: "ultimate", subtype: "双元素融合",
      elements: fu.els, paletteId: fu.palA, traits: ["cross_flare", "chromatic_split"], shapeKind: "body",
      playback, nodeCount: 7,
      tags: [...fu.els, "fusion", "ultimate", "dual_palette", "multilayer", fu.palB, fu.bodyA, fu.bodyB],
      build() {
        const g = createGraphBuilder();
        const seed = fnv1aSeed(id);
        g.addNode("n_pal_a", "palette", 50, 80, { assetId: fu.palA });
        g.addNode("n_pal_b", "palette", 50, 220, { assetId: fu.palB });
        g.addNode("n_el", "element", 220, 220, { assetId: fu.elAsset });
        g.addNode("n_tr_1", "trait", 220, 350, { assetId: "cross_flare", params: { ...SAFE_TRAIT_PARAMS.cross_flare } });
        g.addNode("n_tr_2", "trait", 220, 470, { assetId: "chromatic_split", params: { ...SAFE_TRAIT_PARAMS.chromatic_split } });
        g.addNode("n_base", "body", 460, 100, { assetId: fu.bodyB, seed: seed + 13, frameStart: 0, offsetX: 0, offsetY: 0, scale: safeBodyScale(fu.bodyB), opacity: 0.85 });
        g.addNode("n_apex", "body", 460, 300, { assetId: fu.bodyA, seed, frameStart: 4, offsetX: 0, offsetY: 0, scale: safeBodyScale(fu.bodyA), blend: "max" });
        g.wire("n_pal_b", "n_base", "palette");
        g.wire("n_pal_a", "n_apex", "palette");
        g.wire("n_pal_b", "n_el", "palette");
        g.wire("n_el", "n_apex", "element");
        g.wire("n_tr_1", "n_apex", "trait");
        g.wire("n_tr_2", "n_apex", "trait");
        return wrapVfxFile({
          id, name: fu.name, category: "ultimate", subtype: "双元素融合",
          elements: fu.els, playback,
          anchor: { type: "ground", offset: [0, 0], scale: 1 },
          stage: { scene: fu.scene, target: "dummy", zoom: 2, triggerFrame: 16 },
          graph: g.build()
        });
      }
    }));
  }
}

// @section build_all_2d_recipes | 组装全部 2,178 套程序化 2D 模板索引与构建器
export function build2dRecipes() {
  const out = [];
  appendAttackRecipes(out);
  appendComboRecipes(out);
  appendProjectileRecipes(out);
  appendBeamRecipes(out);
  appendAoeRecipes(out);
  appendImpactRecipes(out);
  appendCastRecipes(out);
  appendStatusRecipes(out);
  appendMovementRecipes(out);
  appendAmbientRecipes(out);
  appendEnvironmentalRecipes(out);
  appendUltimateRecipes(out);
  return out;
}
