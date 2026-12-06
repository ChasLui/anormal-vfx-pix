/**
 * Deterministic MC 3D VFX Template Recipe Engine (396 curated procedural specs).
 * Combined with the 4 curated legacy MC 3D templates, yields exactly 400 MC 3D templates (100x).
 * Browser-safe pure ESM: zero node:* imports, zero Buffer, zero Math.random().
 */
import {
  THEMES,
  SAFE_TRAIT_PARAMS,
  safeBodyScale,
  fnv1aSeed,
  createGraphBuilder
} from "./recipes-2d.js";

const TEMPLATE_TIMESTAMP = "2026-12-06T00:00:00.000Z";

// @section postfx_presets | 定义 6 套 MC 3D 多通道深度后处理组合预设
const POSTFX_SETS = Object.freeze({
  impact: [
    { assetId: "mc_bloom", params: { gain: 1.55, threshold: 0.35, spread: 1.25, tintMix: 0.84, softShoulder: 0.72 } },
    { assetId: "mc_depth_light", params: { radiusBlocks: 6.5, intensity: 1.05, scorch: 0.42, groundRing: 0.36, nearFade: 1.8 } },
    { assetId: "mc_impact_frame", params: { strength: 0.72, threshold: 0.52, radialLines: 0.75 } }
  ],
  ink: [
    { assetId: "mc_bloom", params: { gain: 1.25, threshold: 0.38, spread: 1.15, tintMix: 0.80, softShoulder: 0.74 } },
    { assetId: "mc_env_darken", params: { darken: 0.48, pocketRadius: 3.2, affectSky: 0.75, edgeSoftness: 0.45 } },
    { assetId: "mc_depth_outline", params: { strength: 0.82, edgeThreshold: 0.46, waveSpeed: 4.0, rangeBlocks: 18, desaturate: 0.5 } }
  ],
  warp_heat: [
    { assetId: "mc_bloom", params: { gain: 1.50, threshold: 0.36, spread: 1.25, tintMix: 0.82, softShoulder: 0.72 } },
    { assetId: "mc_depth_light", params: { radiusBlocks: 6.0, intensity: 0.95, scorch: 0.35, groundRing: 0.30, nearFade: 1.8 } },
    { assetId: "mc_space_warp", params: { warpMode: "heat", strength: 0.48, radiusBlocks: 7.0, chromatic: 0.30 } }
  ],
  warp_shock: [
    { assetId: "mc_bloom", params: { gain: 1.55, threshold: 0.36, spread: 1.25, tintMix: 0.82, softShoulder: 0.72 } },
    { assetId: "mc_depth_light", params: { radiusBlocks: 6.5, intensity: 1.05, scorch: 0.25, groundRing: 0.50, nearFade: 1.8 } },
    { assetId: "mc_space_warp", params: { warpMode: "shock", strength: 0.52, radiusBlocks: 7.5, chromatic: 0.35 } }
  ],
  warp_vortex: [
    { assetId: "mc_bloom", params: { gain: 1.48, threshold: 0.35, spread: 1.30, tintMix: 0.85, softShoulder: 0.72 } },
    { assetId: "mc_env_darken", params: { darken: 0.52, pocketRadius: 3.4, affectSky: 0.78, edgeSoftness: 0.45 } },
    { assetId: "mc_space_warp", params: { warpMode: "vortex", strength: 0.55, radiusBlocks: 8.0, chromatic: 0.38 } }
  ],
  outline_light: [
    { assetId: "mc_bloom", params: { gain: 1.45, threshold: 0.36, spread: 1.20, tintMix: 0.82, softShoulder: 0.72 } },
    { assetId: "mc_depth_light", params: { radiusBlocks: 6.0, intensity: 0.95, scorch: 0.30, groundRing: 0.42, nearFade: 1.8 } },
    { assetId: "mc_depth_outline", params: { strength: 0.78, edgeThreshold: 0.48, waveSpeed: 3.8, rangeBlocks: 16, desaturate: 0.42 } }
  ],
  clean_light: [
    { assetId: "mc_bloom", params: { gain: 1.45, threshold: 0.36, spread: 1.25, tintMix: 0.82, softShoulder: 0.72 } },
    { assetId: "mc_depth_light", params: { radiusBlocks: 6.0, intensity: 0.95, scorch: 0.25, groundRing: 0.35, nearFade: 1.8 } }
  ]
});

// @section make_shader_params | 生成合法的 MC 3D 着色器节点参数对象
function shaderParams(meshMode, overrides = {}) {
  return {
    meshMode,
    scaleBlocks: 3.4,
    curvature: 0.55,
    extrudeDepth: 0.18,
    contactRim: 0.65,
    flowStrength: 0.35,
    tiltPitch: 0,
    tiltRoll: 0,
    elevation: meshMode === "ground_ring" ? 0.05 : 1.05,
    glowWeight: 0.86,
    fresnelPower: 2.1,
    dissolveSharp: 0.55,
    noiseSpeed: 1.4,
    ...overrides
  };
}

// @section add_postfx_nodes | 向节点图追加指定后处理组合节点
function addPostFx(g, presetKey) {
  const list = POSTFX_SETS[presetKey] || POSTFX_SETS.clean_light;
  list.forEach((pf, i) => {
    g.addNode(`n_pp_${i + 1}`, "mc_postfx", 820, 50 + i * 190, {
      assetId: pf.assetId,
      params: { ...pf.params }
    });
  });
  return list.length;
}

// @section wrap_mc3d_file | 封装标准 MC 3D 管线 vfx-file/1 工程对象
function wrapMc3dFile({ id, name, category, subtype, elements, playback, anchor, stage, graph }) {
  return {
    format: "vfx-file/1",
    id,
    name,
    category,
    subtype,
    elements,
    pipeline: "mc3d",
    playback,
    anchor,
    stage: {
      scene: stage.scene || "dark",
      target: "dummy",
      zoom: 2,
      triggerFrame: stage.triggerFrame ?? 8,
      viewMode: "3d",
      cameraMode: stage.cameraMode || "third",
      mcEnv: stage.mcEnv || "night_arena",
      debugPass: "final"
    },
    graph,
    meta: {
      source: "template",
      prompt: null,
      createdAt: TEMPLATE_TIMESTAMP,
      updatedAt: TEMPLATE_TIMESTAMP
    }
  };
}

// @section make_mc3d_entry | 生成 MC 3D 模板轻量元数据索引与延迟构建器
function makeMc3dEntry({
  id, name, category, subtype, elements, paletteId, traits, shapeKind,
  playback, nodeCount, tags, build
}) {
  const fileName = `${id}.vfx.json`;
  const cleanTraits = [...new Set((traits || []).filter(Boolean))];
  const cleanTags = [...new Set([
    category, subtype, "mc3d", "3d", "minecraft", shapeKind, playback.mode, paletteId,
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
      pipeline: "mc3d",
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

// @section build_mc3d_melee | 生成 81 套 MC 3D 近战斩击模板（配合 3 套精选共 84 套）
function appendMc3dMelee(out) {
  const archetypes = [
    { key: "ribbon_energy", zh: "立体流光斩", en: "3D Energy Ribbon Slash", subtype: "3D斩击", shader: "mc_energy_mesh", meshMode: "ribbon3d", postfx: "impact", pitch: -10, roll: 14, palIdx: 0, trait: "cross_flare" },
    { key: "ink_crescent", zh: "水墨流金弧斩", en: "3D Ink Gold Crescent", subtype: "3D水墨斩", shader: "mc_ink_gold", meshMode: "ribbon3d", postfx: "ink", pitch: -6, roll: 18, palIdx: 1, brushOverride: "ink_brush", trait: "afterimage" },
    { key: "wave_crest", zh: "浪涌曲面斩", en: "3D Wave Crest Slash", subtype: "3D浪斩", shader: "mc_energy_mesh", meshMode: "wave_crest", postfx: "warp_heat", pitch: -14, roll: 8, palIdx: 0, trait: "heat_shimmer" },
    { key: "cone_cleave", zh: "扇锥冲击斩", en: "3D Cone Cleave", subtype: "3D扇锥", shader: "mc_energy_mesh", meshMode: "cone60", postfx: "impact", pitch: 0, roll: 0, palIdx: 1, trait: "speed_lines" },
    { key: "dual_cross", zh: "双刃十字交斩", en: "3D Dual Cross Slash", subtype: "3D双斩", shader: "mc_energy_mesh", meshMode: "ribbon3d", postfx: "outline_light", dualRibbon: true, palIdx: 0, trait: "chromatic_split" },
    { key: "ink_wave", zh: "飞白墨浪斩", en: "3D Ink Wave Crest", subtype: "3D水墨浪", shader: "mc_ink_gold", meshMode: "wave_crest", postfx: "ink", pitch: -8, roll: -14, palIdx: 2, brushOverride: "ink_brush", trait: "fbm_erosion" },
    { key: "rune_cyber", zh: "符文裂空斩", en: "3D Rune Cyber Slash", subtype: "3D符文斩", shader: "mc_energy_mesh", meshMode: "ribbon3d", postfx: "impact", pitch: -12, roll: 16, palIdx: 2, brushOverride: "rune_ribbon", trait: "chromatic_split" }
  ];
  for (const arch of archetypes) {
    for (const theme of THEMES) {
      // Skip 3 slots closest to the 3 curated attack_melee MC3D templates -> 84 - 3 = 81
      if (arch.key === "ribbon_energy" && theme.key === "fire") continue;
      if (arch.key === "ink_crescent" && theme.key === "physical") continue;
      if (arch.key === "rune_cyber" && theme.key === "arcane") continue;

      const id = `mc3d_melee_${theme.key}_${arch.key}`;
      const paletteId = theme.palettes[arch.palIdx % theme.palettes.length];
      const brushId = arch.brushOverride || theme.brushes[0];
      const name = `3D ${theme.zh}${arch.zh}`;
      const hasEl = Boolean(theme.elementAsset);
      const pfCount = POSTFX_SETS[arch.postfx].length;
      const layerCount = arch.dualRibbon ? 2 : 1;
      const shaderCount = arch.dualRibbon ? 2 : 1;
      const nodeCount = 2 + (hasEl ? 1 : 0) + 1 + shaderCount + layerCount + pfCount;
      const playback = { mode: "oneshot", frames: 22, fps: 24 };

      out.push(makeMc3dEntry({
        id, name, category: "attack_melee", subtype: arch.subtype,
        elements: [theme.elementTag], paletteId, traits: [arch.trait], shapeKind: "ribbon",
        playback, nodeCount,
        tags: [...theme.tags, arch.en, arch.shader, arch.meshMode, arch.postfx, brushId],
        build() {
          const g = createGraphBuilder();
          const seed = fnv1aSeed(id);
          g.addNode("n_tex", "texture", 40, 40, { assetId: brushId });
          g.addNode("n_pal", "palette", 40, 160, { assetId: paletteId });
          if (hasEl) g.addNode("n_el", "element", 220, 70, { assetId: theme.elementAsset });
          g.addNode("n_tr", "trait", 220, 190, { assetId: arch.trait, params: { ...SAFE_TRAIT_PARAMS[arch.trait] } });
          g.addNode("n_sh_1", "mc_shader", 220, 320, {
            assetId: arch.shader,
            params: shaderParams(arch.meshMode, { scaleBlocks: 3.6, tiltPitch: arch.pitch ?? -10, tiltRoll: arch.roll ?? 16, elevation: 1.1 })
          });
          g.addNode("n_rib_1", "ribbon", 500, 130, {
            name: `${theme.zh}${arch.zh}`,
            seed, brushId, frameStart: 3, frameEnd: 16, peakFrame: 9,
            zSplit: { enabled: false, at: 0.42, backFirst: true },
            geometry: { mode: "center", center: [[98, 96], [92, 28], [34, 24], [24, 82]], width: { start: 0.08, peak: 13, end: 0.1, peakAt: 0.54 }, bias: 0.25, flip: true }
          });
          g.wire("n_tex", "n_rib_1", "texture");
          g.wire("n_pal", "n_rib_1", "palette");
          if (hasEl) g.wire("n_el", "n_rib_1", "element");
          g.wire("n_tr", "n_rib_1", "trait");
          g.wire("n_sh_1", "n_rib_1", "shader");

          if (arch.dualRibbon) {
            g.addNode("n_sh_2", "mc_shader", 220, 460, {
              assetId: arch.shader,
              params: shaderParams(arch.meshMode, { scaleBlocks: 3.5, tiltPitch: 16, tiltRoll: -22, elevation: 1.15 })
            });
            g.addNode("n_rib_2", "ribbon", 500, 340, {
              name: `${theme.zh}交错副刃`,
              seed: seed + 19, brushId, frameStart: 6, frameEnd: 18, peakFrame: 12,
              blend: "add", opacity: 0.85,
              zSplit: { enabled: false, at: 0.42, backFirst: true },
              geometry: { mode: "center", center: [[28, 94], [38, 30], [90, 26], [98, 80]], width: { start: 0.08, peak: 12, end: 0.1, peakAt: 0.52 }, bias: 0.24, flip: false }
            });
            g.wire("n_tex", "n_rib_2", "texture");
            g.wire("n_pal", "n_rib_2", "palette");
            g.wire("n_sh_2", "n_rib_2", "shader");
          }

          addPostFx(g, arch.postfx);
          return wrapMc3dFile({
            id, name, category: "attack_melee", subtype: arch.subtype,
            elements: [theme.elementTag], playback,
            anchor: { type: "target", scale: 1.1 },
            stage: { scene: theme.scene, mcEnv: theme.mcEnv, triggerFrame: 8 },
            graph: g.build()
          });
        }
      }));
    }
  }
}

// @section build_mc3d_shield | 生成 47 套 MC 3D 护盾环绕模板（配合 1 套精选共 48 套）
function appendMc3dShield(out) {
  const archetypes = [
    { key: "hex_sphere", zh: "六边形晶盾", en: "3D Hex Sphere Shield", subtype: "3D护盾", shader: "mc_hex_shield", meshMode: "sphere", pattern: "shield", postfx: "warp_shock" },
    { key: "hex_sigil", zh: "晶盾法阵双环", en: "3D Hex Shield And Sigil", subtype: "3D双环盾", shader: "mc_hex_shield", meshMode: "sphere", pattern: "shield", dualSigil: true, postfx: "warp_vortex" },
    { key: "aura_cylinder", zh: "气旋护体光柱", en: "3D Aura Cylinder", subtype: "3D光柱盾", shader: "mc_energy_mesh", meshMode: "cylinder", pattern: "orbit", postfx: "outline_light" },
    { key: "plasma_shell", zh: "等离子球壳阵", en: "3D Plasma Orbit Shell", subtype: "3D球壳", shader: "mc_plasma_volumetric", meshMode: "sphere", pattern: "shield", postfx: "warp_vortex" }
  ];
  for (const arch of archetypes) {
    for (const theme of THEMES) {
      if (arch.key === "hex_sigil" && theme.key === "ice") continue; // 48 - 1 = 47
      const id = `mc3d_shield_${theme.key}_${arch.key}`;
      const paletteId = theme.palettes[0];
      const name = `3D ${theme.zh}${arch.zh}`;
      const hasEl = Boolean(theme.elementAsset);
      const pfCount = POSTFX_SETS[arch.postfx].length;
      const nodeCount = 1 + (hasEl ? 1 : 0) + (arch.dualSigil ? 4 : 2) + pfCount;
      const playback = { mode: "loop", frames: 24, fps: 24 };

      out.push(makeMc3dEntry({
        id, name, category: "buff_shield", subtype: arch.subtype,
        elements: [theme.elementTag], paletteId, traits: [], shapeKind: "emitter",
        playback, nodeCount,
        tags: [...theme.tags, arch.en, arch.shader, arch.meshMode, "loop", "seamless", ...(arch.dualSigil ? ["mc_magic_sigil", "ground_ring", "multilayer"] : [])],
        build() {
          const g = createGraphBuilder();
          const seed = fnv1aSeed(id);
          g.addNode("n_pal", "palette", 40, 120, { assetId: paletteId });
          if (hasEl) g.addNode("n_el", "element", 220, 60, { assetId: theme.elementAsset });
          g.addNode("n_sh_1", "mc_shader", 220, 190, {
            assetId: arch.shader,
            params: shaderParams(arch.meshMode, { scaleBlocks: 2.6, elevation: 1.1, fresnelPower: 2.5 })
          });
          g.addNode("n_emit_1", "emitter", 500, 100, {
            name: `${theme.zh}${arch.zh}`,
            pattern: arch.pattern, count: 14, radius: 24, squash: arch.pattern === "orbit" ? 0.44 : 0.85,
            cycles: 1, size: 2.3, center: [64, 68], seed, seamlessLoop: true
          });
          g.wire("n_pal", "n_emit_1", "palette");
          if (hasEl) g.wire("n_el", "n_emit_1", "element");
          g.wire("n_sh_1", "n_emit_1", "shader");

          if (arch.dualSigil) {
            g.addNode("n_sh_2", "mc_shader", 220, 360, {
              assetId: "mc_magic_sigil",
              params: shaderParams("ground_ring", { scaleBlocks: 4.0, elevation: 0.05, fresnelPower: 1.6 })
            });
            g.addNode("n_emit_2", "emitter", 500, 320, {
              name: `${theme.zh}贴地法阵`,
              pattern: "orbit", count: 12, radius: 28, squash: 0.36, cycles: 1, size: 2.2,
              center: [64, 82], seed: seed + 23, opacity: 0.85, seamlessLoop: true
            });
            g.wire("n_pal", "n_emit_2", "palette");
            g.wire("n_sh_2", "n_emit_2", "shader");
          }

          addPostFx(g, arch.postfx);
          return wrapMc3dFile({
            id, name, category: "buff_shield", subtype: arch.subtype,
            elements: [theme.elementTag], playback,
            anchor: { type: "body", scale: 1.05 },
            stage: { scene: theme.scene, mcEnv: theme.mcEnv, triggerFrame: 0 },
            graph: g.build()
          });
        }
      }));
    }
  }
}

// @section build_mc3d_beam | 生成 48 套 MC 3D 光束与天柱模板
function appendMc3dBeam(out) {
  const archetypes = [
    { key: "lance_beam", zh: "能量激光束", en: "3D Energy Beam Lance", subtype: "3D光束", meshMode: "beam3d", start: [28, 64], end: [100, 64], width: 10, postfx: "impact" },
    { key: "sky_cylinder", zh: "通天裁决光柱", en: "3D Sky Pillar Cylinder", subtype: "3D天柱", meshMode: "cylinder", start: [64, 28], end: [64, 100], width: 11, postfx: "warp_shock", anchor: "ground" },
    { key: "cone_cannon", zh: "扇锥聚能炮", en: "3D Cone Energy Cannon", subtype: "3D光炮", meshMode: "cone60", start: [28, 64], end: [100, 64], width: 12, postfx: "ink" },
    { key: "sigil_beam", zh: "法阵联动光柱", en: "3D Sigil Linked Beam", subtype: "3D法阵束", meshMode: "beam3d", start: [28, 64], end: [100, 64], width: 10.5, withSigil: true, postfx: "warp_heat" }
  ];
  for (const arch of archetypes) {
    for (const theme of THEMES) {
      const id = `mc3d_beam_${theme.key}_${arch.key}`;
      const paletteId = theme.palettes[0];
      const name = `3D ${theme.zh}${arch.zh}`;
      const hasEl = Boolean(theme.elementAsset);
      const pfCount = POSTFX_SETS[arch.postfx].length;
      const nodeCount = 1 + (hasEl ? 1 : 0) + (arch.withSigil ? 4 : 2) + pfCount;
      const playback = { mode: "travel", frames: 24, fps: 24 };

      out.push(makeMc3dEntry({
        id, name, category: "mc3d_beam", subtype: arch.subtype,
        elements: [theme.elementTag], paletteId, traits: [], shapeKind: "beam",
        playback, nodeCount,
        tags: [...theme.tags, arch.en, "mc_energy_mesh", arch.meshMode, ...(arch.withSigil ? ["mc_magic_sigil", "ground_ring", "multilayer"] : [])],
        build() {
          const g = createGraphBuilder();
          const seed = fnv1aSeed(id);
          g.addNode("n_pal", "palette", 40, 120, { assetId: paletteId });
          if (hasEl) g.addNode("n_el", "element", 220, 60, { assetId: theme.elementAsset });
          g.addNode("n_sh_1", "mc_shader", 220, 190, {
            assetId: "mc_energy_mesh",
            params: shaderParams(arch.meshMode, { scaleBlocks: 4.2, elevation: 1.15 })
          });
          g.addNode("n_beam", "beam", 500, 100, {
            name: `${theme.zh}${arch.zh}`,
            start: [...arch.start], end: [...arch.end], width: arch.width,
            frameStart: 1, chargeFrames: 4, holdFrames: 9, fadeFrames: 5,
            jagged: 0.16, pulseFreq: 2.2, endFlare: true, seed
          });
          g.wire("n_pal", "n_beam", "palette");
          if (hasEl) g.wire("n_el", "n_beam", "element");
          g.wire("n_sh_1", "n_beam", "shader");

          if (arch.withSigil) {
            g.addNode("n_sh_2", "mc_shader", 220, 360, {
              assetId: "mc_magic_sigil",
              params: shaderParams("ground_ring", { scaleBlocks: 3.8, elevation: 0.05 })
            });
            g.addNode("n_ring", "custom_shape", 500, 320, {
              name: `${theme.zh}发射法阵`,
              seed: seed + 17, frameCount: 24, opacity: 0.82,
              curves: [{ mode: "ellipse", cx: 36, cy: 64, rx: 14, ry: 22, frameStart: 1, frameEnd: 18, peakFrame: 9, widthPeak: 7, brushId: "rune_ribbon" }]
            });
            g.wire("n_pal", "n_ring", "palette");
            g.wire("n_sh_2", "n_ring", "shader");
          }

          addPostFx(g, arch.postfx);
          return wrapMc3dFile({
            id, name, category: "mc3d_beam", subtype: arch.subtype,
            elements: [theme.elementTag], playback,
            anchor: { type: arch.anchor || "caster_to_target", scale: 1.1 },
            stage: { scene: theme.scene, mcEnv: theme.mcEnv, triggerFrame: 6 },
            graph: g.build()
          });
        }
      }));
    }
  }
}

// @section build_mc3d_aoe | 生成 60 套 MC 3D 爆发、穹顶与地裂模板
function appendMc3dAoe(out) {
  const archetypes = [
    { key: "plasma_sphere", zh: "体积奇点球", en: "3D Volumetric Plasma Sphere", subtype: "3D奇点", shader: "mc_plasma_volumetric", meshMode: "sphere", bodyId: "black_hole", postfx: "warp_vortex", frames: 32 },
    { key: "shock_dome", zh: "冲击穹顶爆", en: "3D Shockwave Dome", subtype: "3D穹顶", shader: "mc_energy_mesh", meshMode: "dome", bodyId: "nuclear_plume", postfx: "warp_shock", frames: 32 },
    { key: "ground_rupture", zh: "地裂断层爆", en: "3D Ground Rupture", subtype: "3D地裂", shader: "mc_energy_mesh", meshMode: "rupture", bodyId: "meteor_strike", postfx: "impact", frames: 30 },
    { key: "vortex_cylinder", zh: "旋涡气旋柱", en: "3D Vortex Cylinder", subtype: "3D气旋", shader: "mc_energy_mesh", meshMode: "cylinder", bodyId: "tornado_vortex", postfx: "warp_vortex", frames: 32 },
    { key: "pillar_dome", zh: "天柱穹顶双阵", en: "3D Pillar Dome Arena", subtype: "3D双阵爆", shader: "mc_plasma_volumetric", meshMode: "dome", bodyId: "holy_pillar", dualSigil: true, postfx: "outline_light", frames: 32 }
  ];
  for (const arch of archetypes) {
    for (const theme of THEMES) {
      const id = `mc3d_aoe_${theme.key}_${arch.key}`;
      const paletteId = theme.palettes[0];
      const name = `3D ${theme.zh}${arch.zh}`;
      const hasEl = Boolean(theme.elementAsset);
      const pfCount = POSTFX_SETS[arch.postfx].length;
      const nodeCount = 1 + (hasEl ? 1 : 0) + (arch.dualSigil ? 4 : 2) + pfCount;
      const playback = { mode: "oneshot", frames: arch.frames, fps: 24 };

      out.push(makeMc3dEntry({
        id, name, category: "mc3d_aoe", subtype: arch.subtype,
        elements: [theme.elementTag], paletteId, traits: [], shapeKind: "body",
        playback, nodeCount,
        tags: [...theme.tags, arch.en, arch.shader, arch.meshMode, arch.bodyId, ...(arch.dualSigil ? ["mc_magic_sigil", "ground_ring", "multilayer"] : [])],
        build() {
          const g = createGraphBuilder();
          const seed = fnv1aSeed(id);
          g.addNode("n_pal", "palette", 40, 120, { assetId: paletteId });
          if (hasEl) g.addNode("n_el", "element", 220, 60, { assetId: theme.elementAsset });
          g.addNode("n_sh_1", "mc_shader", 220, 190, {
            assetId: arch.shader,
            params: shaderParams(arch.meshMode, { scaleBlocks: 4.2, elevation: arch.meshMode === "rupture" ? 0.08 : 0.85 })
          });
          g.addNode("n_body", "body", 500, 110, {
            assetId: arch.bodyId, seed, frameStart: 0, offsetX: 0, offsetY: 0, scale: safeBodyScale(arch.bodyId)
          });
          g.wire("n_pal", "n_body", "palette");
          if (hasEl) g.wire("n_el", "n_body", "element");
          g.wire("n_sh_1", "n_body", "shader");

          if (arch.dualSigil) {
            g.addNode("n_sh_2", "mc_shader", 220, 360, {
              assetId: "mc_magic_sigil",
              params: shaderParams("ground_ring", { scaleBlocks: 4.6, elevation: 0.04 })
            });
            g.addNode("n_sigil", "body", 500, 330, {
              assetId: "magic_circle", seed: seed + 17, frameStart: 0, offsetX: 0, offsetY: 6, scale: 0.78, opacity: 0.82
            });
            g.wire("n_pal", "n_sigil", "palette");
            g.wire("n_sh_2", "n_sigil", "shader");
          }

          addPostFx(g, arch.postfx);
          return wrapMc3dFile({
            id, name, category: "mc3d_aoe", subtype: arch.subtype,
            elements: [theme.elementTag], playback,
            anchor: { type: "ground", scale: 1.15 },
            stage: { scene: theme.scene, mcEnv: theme.mcEnv, triggerFrame: 8 },
            graph: g.build()
          });
        }
      }));
    }
  }
}

// @section build_mc3d_projectile | 生成 36 套 MC 3D 弹道与冲击锥模板
function appendMc3dProjectile(out) {
  const archetypes = [
    { key: "energy_bolt", zh: "流光贯矢", en: "3D Energy Projectile", subtype: "3D弹道", shader: "mc_energy_mesh", meshMode: "projectile3d", shape: "arrow", path: "linear", postfx: "clean_light" },
    { key: "plasma_orb", zh: "等离子魔球", en: "3D Plasma Orb", subtype: "3D法球", shader: "mc_plasma_volumetric", meshMode: "sphere", shape: "orb", path: "arc", postfx: "warp_heat" },
    { key: "cone_piercer", zh: "扇锥破空弹", en: "3D Cone Piercer", subtype: "3D破空弹", shader: "mc_energy_mesh", meshMode: "cone60", shape: "shard", path: "curve", withHit: true, postfx: "impact" }
  ];
  for (const arch of archetypes) {
    for (const theme of THEMES) {
      const id = `mc3d_proj_${theme.key}_${arch.key}`;
      const paletteId = theme.palettes[0];
      const brushId = theme.brushes[0];
      const name = `3D ${theme.zh}${arch.zh}`;
      const hasEl = Boolean(theme.elementAsset);
      const pfCount = POSTFX_SETS[arch.postfx].length;
      const nodeCount = 2 + (hasEl ? 1 : 0) + (arch.withHit ? 4 : 2) + pfCount;
      const playback = { mode: "travel", frames: 24, fps: 24 };

      out.push(makeMc3dEntry({
        id, name, category: "mc3d_projectile", subtype: arch.subtype,
        elements: [theme.elementTag], paletteId, traits: [], shapeKind: "projectile",
        playback, nodeCount,
        tags: [...theme.tags, arch.en, arch.shader, arch.meshMode, arch.shape, ...(arch.withHit ? ["multilayer"] : [])],
        build() {
          const g = createGraphBuilder();
          const seed = fnv1aSeed(id);
          g.addNode("n_tex", "texture", 40, 40, { assetId: brushId });
          g.addNode("n_pal", "palette", 40, 160, { assetId: paletteId });
          if (hasEl) g.addNode("n_el", "element", 220, 60, { assetId: theme.elementAsset });
          g.addNode("n_sh_1", "mc_shader", 220, 190, {
            assetId: arch.shader,
            params: shaderParams(arch.meshMode, { scaleBlocks: 2.6, elevation: 1.25 })
          });
          g.addNode("n_proj", "projectile", 500, 110, {
            name: `${theme.zh}${arch.zh}`,
            shape: arch.shape, path: arch.path, easing: "accel",
            start: [22, 66], end: [100, 64], arcHeight: 12, waveAmp: 8, waveCycles: 2,
            frameStart: 1, frameEnd: 13, headRadius: 5.5, trailLen: 0.42, seed
          });
          g.wire("n_tex", "n_proj", "texture");
          g.wire("n_pal", "n_proj", "palette");
          if (hasEl) g.wire("n_el", "n_proj", "element");
          g.wire("n_sh_1", "n_proj", "shader");

          if (arch.withHit) {
            g.addNode("n_sh_2", "mc_shader", 220, 360, {
              assetId: "mc_energy_mesh",
              params: shaderParams("dome", { scaleBlocks: 2.4, elevation: 1.0 })
            });
            g.addNode("n_hit", "body", 500, 320, {
              assetId: "hit_burst", seed: seed + 19, frameStart: 12, offsetX: 28, offsetY: 0, scale: 0.74
            });
            g.wire("n_pal", "n_hit", "palette");
            g.wire("n_sh_2", "n_hit", "shader");
          }

          addPostFx(g, arch.postfx);
          return wrapMc3dFile({
            id, name, category: "mc3d_projectile", subtype: arch.subtype,
            elements: [theme.elementTag], playback,
            anchor: { type: "caster_to_target", scale: 1.05 },
            stage: { scene: theme.scene, mcEnv: theme.mcEnv, triggerFrame: 12 },
            graph: g.build()
          });
        }
      }));
    }
  }
}

// @section build_mc3d_sigil | 生成 48 套 MC 3D 法阵与仪式领域模板
function appendMc3dSigil(out) {
  const archetypes = [
    { key: "ground_seal", zh: "贴地刻纹法阵", en: "3D Ground Magic Sigil", subtype: "3D法阵", mode: "ground_seal", postfx: "clean_light" },
    { key: "ritual_dome", zh: "仪阵奇点核", en: "3D Ritual Plasma Core", subtype: "3D仪阵", mode: "ritual_dome", postfx: "warp_vortex" },
    { key: "ink_seal", zh: "水墨流金法印", en: "3D Ink Gold Sigil", subtype: "3D墨印", mode: "ink_seal", postfx: "ink" },
    { key: "hex_sanctuary", zh: "晶壳圣域法阵", en: "3D Hex Sanctuary Sigil", subtype: "3D圣域", mode: "hex_sanctuary", postfx: "outline_light" }
  ];
  for (const arch of archetypes) {
    for (const theme of THEMES) {
      const id = `mc3d_sigil_${theme.key}_${arch.key}`;
      const paletteId = theme.palettes[arch.mode === "ink_seal" ? 1 : 0];
      const name = `3D ${theme.zh}${arch.zh}`;
      const hasEl = Boolean(theme.elementAsset);
      const pfCount = POSTFX_SETS[arch.postfx].length;
      const isDual = arch.mode === "ritual_dome" || arch.mode === "hex_sanctuary";
      const nodeCount = 1 + (hasEl ? 1 : 0) + (isDual ? 4 : 2) + pfCount;
      const shapeKind = arch.mode === "ink_seal" ? "custom_shape" : "body";
      const playback = { mode: "oneshot", frames: 32, fps: 24 };

      out.push(makeMc3dEntry({
        id, name, category: "mc3d_sigil", subtype: arch.subtype,
        elements: [theme.elementTag], paletteId, traits: [], shapeKind,
        playback, nodeCount,
        tags: [...theme.tags, arch.en, arch.mode === "ink_seal" ? "mc_ink_gold" : "mc_magic_sigil", "ground_ring", ...(isDual ? ["multilayer"] : [])],
        build() {
          const g = createGraphBuilder();
          const seed = fnv1aSeed(id);
          g.addNode("n_pal", "palette", 40, 120, { assetId: paletteId });
          if (hasEl) g.addNode("n_el", "element", 220, 60, { assetId: theme.elementAsset });

          if (arch.mode === "ink_seal") {
            g.addNode("n_sh_1", "mc_shader", 220, 190, {
              assetId: "mc_ink_gold",
              params: shaderParams("ground_ring", { scaleBlocks: 4.2, elevation: 0.05 })
            });
            g.addNode("n_cs", "custom_shape", 500, 120, {
              name: `${theme.zh}流金法印`,
              seed, frameCount: 32,
              curves: [
                { mode: "ellipse", cx: 64, cy: 64, rx: 32, ry: 20, frameStart: 1, frameEnd: 26, peakFrame: 13, widthPeak: 8, brushId: "ink_brush" },
                { mode: "ellipse", cx: 64, cy: 64, rx: 20, ry: 20, frameStart: 4, frameEnd: 28, peakFrame: 16, widthPeak: 7, brushId: "rune_ribbon" }
              ]
            });
            g.wire("n_pal", "n_cs", "palette");
            if (hasEl) g.wire("n_el", "n_cs", "element");
            g.wire("n_sh_1", "n_cs", "shader");
          } else {
            g.addNode("n_sh_1", "mc_shader", 220, 190, {
              assetId: "mc_magic_sigil",
              params: shaderParams("ground_ring", { scaleBlocks: 4.4, elevation: 0.05 })
            });
            g.addNode("n_sigil", "body", 500, 110, {
              assetId: "magic_circle", seed, frameStart: 0, offsetX: 0, offsetY: 4, scale: 0.82
            });
            g.wire("n_pal", "n_sigil", "palette");
            if (hasEl) g.wire("n_el", "n_sigil", "element");
            g.wire("n_sh_1", "n_sigil", "shader");

            if (arch.mode === "ritual_dome") {
              g.addNode("n_sh_2", "mc_shader", 220, 360, {
                assetId: "mc_plasma_volumetric",
                params: shaderParams("sphere", { scaleBlocks: 2.5, elevation: 1.3 })
              });
              g.addNode("n_core", "body", 500, 330, {
                assetId: "black_hole", seed: seed + 17, frameStart: 3, offsetX: 0, offsetY: -6, scale: 0.72, blend: "add"
              });
              g.wire("n_pal", "n_core", "palette");
              g.wire("n_sh_2", "n_core", "shader");
            } else if (arch.mode === "hex_sanctuary") {
              g.addNode("n_sh_2", "mc_shader", 220, 360, {
                assetId: "mc_hex_shield",
                params: shaderParams("dome", { scaleBlocks: 3.4, elevation: 0.2 })
              });
              g.addNode("n_dome", "custom_shape", 500, 330, {
                name: `${theme.zh}晶壳穹顶`,
                seed: seed + 23, frameCount: 32, opacity: 0.80,
                curves: [{ mode: "ellipse", cx: 64, cy: 64, rx: 28, ry: 22, frameStart: 2, frameEnd: 26, peakFrame: 14, widthPeak: 7.5, brushId: "shard_edge" }]
              });
              g.wire("n_pal", "n_dome", "palette");
              g.wire("n_sh_2", "n_dome", "shader");
            }
          }

          addPostFx(g, arch.postfx);
          return wrapMc3dFile({
            id, name, category: "mc3d_sigil", subtype: arch.subtype,
            elements: [theme.elementTag], playback,
            anchor: { type: "ground", scale: 1.1 },
            stage: { scene: theme.scene, mcEnv: theme.mcEnv, triggerFrame: 10 },
            graph: g.build()
          });
        }
      }));
    }
  }
}

// @section build_mc3d_relief | 生成 36 套 MC 3D 像素体素浮雕模板（覆盖全部 14 种白模主体）
function appendMc3dRelief(out) {
  const burstBodies = ["hit_burst", "ice_shatter", "dimensional_slash"];
  const archetypes = [
    { key: "relief_burst", zh: "体素浮雕爆点", en: "3D Pixel Relief Burst", subtype: "3D浮雕爆", postfx: "outline_light", frames: 24 },
    { key: "relief_boss", zh: "体素浮雕奥义", en: "3D Pixel Relief Apex", subtype: "3D浮雕技", postfx: "impact", frames: 36 },
    { key: "relief_sigil", zh: "浮雕法阵双显", en: "3D Pixel Relief Sigil", subtype: "3D浮雕阵", dualSigil: true, postfx: "ink", frames: 36 }
  ];
  for (let ai = 0; ai < archetypes.length; ai++) {
    const arch = archetypes[ai];
    for (let ti = 0; ti < THEMES.length; ti++) {
      const theme = THEMES[ti];
      const bodyId = ai === 0
        ? burstBodies[ti % burstBodies.length]
        : (ai === 1 ? theme.apexBody : theme.apexBodyPro);
      const id = `mc3d_relief_${theme.key}_${arch.key}`;
      const paletteId = theme.palettes[ai % theme.palettes.length];
      const name = `3D ${theme.zh}${arch.zh}`;
      const hasEl = Boolean(theme.elementAsset);
      const pfCount = POSTFX_SETS[arch.postfx].length;
      const nodeCount = 1 + (hasEl ? 1 : 0) + (arch.dualSigil ? 4 : 2) + pfCount;
      const playback = { mode: "oneshot", frames: arch.frames, fps: 24 };

      out.push(makeMc3dEntry({
        id, name, category: "mc3d_relief", subtype: arch.subtype,
        elements: [theme.elementTag], paletteId, traits: [], shapeKind: "body",
        playback, nodeCount,
        tags: [...theme.tags, arch.en, "mc_pixel_relief", "relief3d", bodyId, ...(arch.dualSigil ? ["mc_magic_sigil", "multilayer"] : [])],
        build() {
          const g = createGraphBuilder();
          const seed = fnv1aSeed(id);
          g.addNode("n_pal", "palette", 40, 120, { assetId: paletteId });
          if (hasEl) g.addNode("n_el", "element", 220, 60, { assetId: theme.elementAsset });
          g.addNode("n_sh_1", "mc_shader", 220, 190, {
            assetId: "mc_pixel_relief",
            params: shaderParams("relief3d", { scaleBlocks: 3.4, extrudeDepth: 0.24, elevation: 1.15 })
          });
          g.addNode("n_body", "body", 500, 110, {
            assetId: bodyId, seed, frameStart: 0, offsetX: 0, offsetY: 0, scale: safeBodyScale(bodyId)
          });
          g.wire("n_pal", "n_body", "palette");
          if (hasEl) g.wire("n_el", "n_body", "element");
          g.wire("n_sh_1", "n_body", "shader");

          if (arch.dualSigil) {
            g.addNode("n_sh_2", "mc_shader", 220, 360, {
              assetId: "mc_magic_sigil",
              params: shaderParams("ground_ring", { scaleBlocks: 4.2, elevation: 0.04 })
            });
            g.addNode("n_sigil", "body", 500, 330, {
              assetId: "magic_circle", seed: seed + 17, frameStart: 0, offsetX: 0, offsetY: 6, scale: 0.78, opacity: 0.80
            });
            g.wire("n_pal", "n_sigil", "palette");
            g.wire("n_sh_2", "n_sigil", "shader");
          }

          addPostFx(g, arch.postfx);
          return wrapMc3dFile({
            id, name, category: "mc3d_relief", subtype: arch.subtype,
            elements: [theme.elementTag], playback,
            anchor: { type: "ground", scale: 1.1 },
            stage: { scene: theme.scene, mcEnv: theme.mcEnv, triggerFrame: 10 },
            graph: g.build()
          });
        }
      }));
    }
  }
}

// @section build_mc3d_ultimate | 生成 40 套 MC 3D 多形态终极奥义模板（36 主题 + 4 史诗三层）
function appendMc3dUltimate(out) {
  const archetypes = [
    { key: "eclipse_realm", zh: "终焉奇点崩域", en: "3D Eclipse Collapse Realm", subtype: "3D终极奥义", postfx: "warp_vortex", frames: 40 },
    { key: "ink_tempest", zh: "水墨次元破界", en: "3D Ink Dimensional Sever", subtype: "3D水墨奥义", postfx: "ink", frames: 36 },
    { key: "dragon_descent", zh: "法阵降临终结", en: "3D Grand Descent Finale", subtype: "3D降临奥义", postfx: "impact", frames: 42 }
  ];
  for (const arch of archetypes) {
    for (const theme of THEMES) {
      const id = `mc3d_ult_${theme.key}_${arch.key}`;
      const paletteId = theme.palettes[0];
      const name = `3D ${theme.zh}·${arch.zh}`;
      const hasEl = Boolean(theme.elementAsset);
      const pfCount = POSTFX_SETS[arch.postfx].length;
      const extraTex = arch.key === "ink_tempest" ? 1 : 0;
      const nodeCount = 1 + extraTex + (hasEl ? 1 : 0) + 4 + pfCount;
      const playback = { mode: "oneshot", frames: arch.frames, fps: 24 };
      const shapeKind = arch.key === "ink_tempest" ? "ribbon" : "body";

      out.push(makeMc3dEntry({
        id, name, category: "mc3d_ultimate", subtype: arch.subtype,
        elements: [theme.elementTag], paletteId, traits: [], shapeKind,
        playback, nodeCount,
        tags: [...theme.tags, arch.en, "ultimate", "boss", "multilayer", "body"],
        build() {
          const g = createGraphBuilder();
          const seed = fnv1aSeed(id);
          g.addNode("n_pal", "palette", 40, 140, { assetId: paletteId });
          if (hasEl) g.addNode("n_el", "element", 220, 60, { assetId: theme.elementAsset });

          if (arch.key === "eclipse_realm") {
            g.addNode("n_sh_1", "mc_shader", 220, 190, { assetId: "mc_magic_sigil", params: shaderParams("ground_ring", { scaleBlocks: 4.8, elevation: 0.05 }) });
            g.addNode("n_sh_2", "mc_shader", 220, 350, { assetId: "mc_plasma_volumetric", params: shaderParams("sphere", { scaleBlocks: 3.4, elevation: 1.3 }) });
            g.addNode("n_base", "body", 500, 100, { assetId: "magic_circle", seed: seed + 11, frameStart: 0, offsetX: 0, offsetY: 6, scale: 0.78, opacity: 0.82 });
            g.addNode("n_apex", "body", 500, 310, { assetId: "singularity_eclipse", seed, frameStart: 3, offsetX: 0, offsetY: 0, scale: safeBodyScale("singularity_eclipse"), blend: "max" });
            g.wire("n_pal", "n_base", "palette");
            g.wire("n_sh_1", "n_base", "shader");
            g.wire("n_pal", "n_apex", "palette");
            if (hasEl) g.wire("n_el", "n_apex", "element");
            g.wire("n_sh_2", "n_apex", "shader");
          } else if (arch.key === "ink_tempest") {
            g.addNode("n_tex", "texture", 40, 30, { assetId: "ink_brush" });
            g.addNode("n_sh_1", "mc_shader", 220, 190, { assetId: "mc_ink_gold", params: shaderParams("ribbon3d", { scaleBlocks: 4.0, tiltPitch: -12, tiltRoll: 18, elevation: 1.2 }) });
            g.addNode("n_sh_2", "mc_shader", 220, 350, { assetId: "mc_pixel_relief", params: shaderParams("relief3d", { scaleBlocks: 3.6, extrudeDepth: 0.24, elevation: 1.15 }) });
            g.addNode("n_rib", "ribbon", 500, 100, {
              name: `${theme.zh}水墨起斩`,
              seed: seed + 11, brushId: "ink_brush", frameStart: 1, frameEnd: 13, peakFrame: 7,
              zSplit: { enabled: false, at: 0.42, backFirst: true },
              geometry: { mode: "center", center: [[96, 94], [90, 28], [34, 24], [26, 80]], width: { start: 0.08, peak: 12, end: 0.1, peakAt: 0.54 }, bias: 0.25, flip: true }
            });
            g.addNode("n_apex", "body", 500, 310, { assetId: "dimensional_slash", seed, frameStart: 4, offsetX: 0, offsetY: 0, scale: safeBodyScale("dimensional_slash"), blend: "max" });
            g.wire("n_tex", "n_rib", "texture");
            g.wire("n_pal", "n_rib", "palette");
            g.wire("n_sh_1", "n_rib", "shader");
            g.wire("n_pal", "n_apex", "palette");
            if (hasEl) g.wire("n_el", "n_apex", "element");
            g.wire("n_sh_2", "n_apex", "shader");
          } else {
            g.addNode("n_sh_1", "mc_shader", 220, 190, { assetId: "mc_magic_sigil", params: shaderParams("ground_ring", { scaleBlocks: 4.8, elevation: 0.05 }) });
            g.addNode("n_sh_2", "mc_shader", 220, 350, { assetId: "mc_energy_mesh", params: shaderParams("dome", { scaleBlocks: 4.0, elevation: 0.9 }) });
            g.addNode("n_base", "body", 500, 100, { assetId: "magic_circle", seed: seed + 11, frameStart: 0, offsetX: 0, offsetY: 6, scale: 0.78, opacity: 0.84 });
            g.addNode("n_apex", "body", 500, 310, { assetId: theme.apexBody, seed, frameStart: 3, offsetX: 0, offsetY: 0, scale: safeBodyScale(theme.apexBody), blend: "max" });
            g.wire("n_pal", "n_base", "palette");
            g.wire("n_sh_1", "n_base", "shader");
            g.wire("n_pal", "n_apex", "palette");
            if (hasEl) g.wire("n_el", "n_apex", "element");
            g.wire("n_sh_2", "n_apex", "shader");
          }

          addPostFx(g, arch.postfx);
          return wrapMc3dFile({
            id, name, category: "mc3d_ultimate", subtype: arch.subtype,
            elements: [theme.elementTag], playback,
            anchor: { type: "ground", scale: 1.2 },
            stage: { scene: theme.scene, mcEnv: theme.mcEnv, triggerFrame: 12 },
            graph: g.build()
          });
        }
      }));
    }
  }

  // 4 Grand 3-layer MC 3D masterpieces -> 36 + 4 = 40
  const grands = [
    { key: "celestial_array", name: "3D 太虚万剑归宗·三层终极阵", els: ["holy", "physical"], palA: "elem_holy", palB: "obsidian_gold", elAsset: "holy", bodyId: "celestial_sword_array", postfx: "ink", mcEnv: "night_arena", scene: "cathedral" },
    { key: "thunder_dragon", name: "3D 九霄雷龙降世·苍穹劫域", els: ["lightning", "arcane"], palA: "elem_thunder", palB: "cyber_neon", elAsset: "thunder", bodyId: "heavenly_thunder_dragon", postfx: "impact", mcEnv: "night_arena", scene: "dark" },
    { key: "inferno_eclipse", name: "3D 赤莲天蚀·熔岩终焉领域", els: ["fire", "dark"], palA: "solar_flare", palB: "elem_void", elAsset: "fire", bodyId: "dragon_flame_cleave_pro", postfx: "warp_vortex", mcEnv: "dusk_ruins", scene: "dungeon" },
    { key: "prism_aegis", name: "3D 棱晶圣域·星辰护界天柱", els: ["ice", "arcane"], palA: "elem_ice", palB: "elem_arcane", elAsset: "arcane", bodyId: "holy_pillar", postfx: "warp_shock", mcEnv: "night_arena", scene: "cathedral" }
  ];
  for (const gr of grands) {
    const id = `mc3d_ult_grand_${gr.key}`;
    const pfCount = POSTFX_SETS[gr.postfx].length;
    const playback = { mode: "oneshot", frames: 48, fps: 24 };
    out.push(makeMc3dEntry({
      id, name: gr.name, category: "mc3d_ultimate", subtype: "3D史诗三层",
      elements: gr.els, paletteId: gr.palA, traits: ["cross_flare"], shapeKind: "body",
      playback, nodeCount: 10 + pfCount,
      tags: [...gr.els, "grand", "ultimate", "multilayer", "mc_magic_sigil", "mc_hex_shield", "mc_pixel_relief", gr.bodyId],
      build() {
        const g = createGraphBuilder();
        const seed = fnv1aSeed(id);
        g.addNode("n_pal_a", "palette", 40, 80, { assetId: gr.palA });
        g.addNode("n_pal_b", "palette", 40, 210, { assetId: gr.palB });
        g.addNode("n_el", "element", 200, 120, { assetId: gr.elAsset });
        g.addNode("n_tr", "trait", 200, 240, { assetId: "cross_flare", params: { ...SAFE_TRAIT_PARAMS.cross_flare } });
        g.addNode("n_sh_1", "mc_shader", 200, 360, { assetId: "mc_magic_sigil", params: shaderParams("ground_ring", { scaleBlocks: 5.0, elevation: 0.04 }) });
        g.addNode("n_sh_2", "mc_shader", 200, 490, { assetId: "mc_hex_shield", params: shaderParams("dome", { scaleBlocks: 3.6, elevation: 0.4 }) });
        g.addNode("n_sh_3", "mc_shader", 200, 620, { assetId: "mc_pixel_relief", params: shaderParams("relief3d", { scaleBlocks: 3.8, extrudeDepth: 0.26, elevation: 1.2 }) });
        g.addNode("n_l1", "body", 500, 80, { assetId: "magic_circle", seed: seed + 11, frameStart: 0, offsetX: 0, offsetY: 6, scale: 0.78, opacity: 0.82 });
        g.addNode("n_l2", "custom_shape", 500, 260, {
          name: "护界穹顶", seed: seed + 23, frameCount: 48, opacity: 0.72, blend: "add",
          curves: [{ mode: "ellipse", cx: 64, cy: 64, rx: 30, ry: 24, frameStart: 2, frameEnd: 38, peakFrame: 18, widthPeak: 7.5, brushId: "rune_ribbon" }]
        });
        g.addNode("n_l3", "body", 500, 440, { assetId: gr.bodyId, seed, frameStart: 4, offsetX: 0, offsetY: 0, scale: safeBodyScale(gr.bodyId), blend: "max" });
        g.wire("n_pal_b", "n_l1", "palette");
        g.wire("n_sh_1", "n_l1", "shader");
        g.wire("n_pal_b", "n_l2", "palette");
        g.wire("n_sh_2", "n_l2", "shader");
        g.wire("n_pal_a", "n_l3", "palette");
        g.wire("n_el", "n_l3", "element");
        g.wire("n_tr", "n_l3", "trait");
        g.wire("n_sh_3", "n_l3", "shader");
        addPostFx(g, gr.postfx);
        return wrapMc3dFile({
          id, name: gr.name, category: "mc3d_ultimate", subtype: "3D史诗三层",
          elements: gr.els, playback,
          anchor: { type: "ground", scale: 1.25 },
          stage: { scene: gr.scene, mcEnv: gr.mcEnv, triggerFrame: 16 },
          graph: g.build()
        });
      }
    }));
  }
}

// @section build_all_mc3d_recipes | 组装全部 396 套程序化 MC 3D 模板索引与构建器
export function buildMc3dRecipes() {
  const out = [];
  appendMc3dMelee(out);
  appendMc3dShield(out);
  appendMc3dBeam(out);
  appendMc3dAoe(out);
  appendMc3dProjectile(out);
  appendMc3dSigil(out);
  appendMc3dRelief(out);
  appendMc3dUltimate(out);
  return out;
}
