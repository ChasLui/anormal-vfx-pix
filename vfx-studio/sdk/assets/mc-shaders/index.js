/**
 * NetEase Minecraft 3D Mesh Shader Definitions.
 * Used uniformly by the Studio WebGL 3D previewer and the MC 3D resource-pack exporter.
 */

// @section shared_3d_params | 生成 MC 3D 着色器共享参数定义
function shared3dParams(overrides = {}) {
  return {
    meshMode: {
      type: "select",
      label: "3D 形态映射",
      value: overrides.meshMode ?? "auto",
      options: [
        { value: "auto", label: "自动推断" },
        { value: "ribbon3d", label: "3D 立体曲面" },
        { value: "cylinder", label: "3D 光柱/气旋" },
        { value: "sphere", label: "3D 能量球壳" },
        { value: "dome", label: "3D 冲击穹顶" },
        { value: "ground_ring", label: "3D 贴地法阵" },
        { value: "relief3d", label: "3D 像素浮雕" },
        { value: "cone60", label: "60° 冲击扇锥" },
        { value: "rupture", label: "3D 地裂断层" },
        { value: "wave_crest", label: "3D 浪涌曲面" }
      ]
    },
    scaleBlocks: { type: "range", label: "世界尺度(格)", value: overrides.scaleBlocks ?? 3.2, min: 0.5, max: 12.0, step: 0.1 },
    curvature: { type: "range", label: "3D 弯曲包络", value: overrides.curvature ?? 0.55, min: 0.0, max: 1.2, step: 0.05 },
    extrudeDepth: { type: "range", label: "3D 立体厚度", value: overrides.extrudeDepth ?? 0.18, min: 0.02, max: 0.45, step: 0.02 },
    contactRim: { type: "range", label: "深度接触光边", value: overrides.contactRim ?? 0.65, min: 0.0, max: 1.5, step: 0.05 },
    flowStrength: { type: "range", label: "双相流动强度", value: overrides.flowStrength ?? 0.35, min: 0.0, max: 1.0, step: 0.05 },
    tiltPitch: { type: "range", label: "俯仰倾角(°)", value: overrides.tiltPitch ?? 0, min: -90, max: 90, step: 1 },
    tiltRoll: { type: "range", label: "横滚倾角(°)", value: overrides.tiltRoll ?? 0, min: -90, max: 90, step: 1 },
    elevation: { type: "range", label: "离地高度(格)", value: overrides.elevation ?? 1.0, min: 0.0, max: 4.0, step: 0.05 },
    glowWeight: { type: "range", label: "泛光标记权重", value: overrides.glowWeight ?? 0.85, min: 0.0, max: 1.0, step: 0.05 },
    fresnelPower: { type: "range", label: "菲涅耳锐度", value: overrides.fresnelPower ?? 2.2, min: 0.5, max: 5.0, step: 0.1 },
    dissolveSharp: { type: "range", label: "边缘碎散度", value: overrides.dissolveSharp ?? 0.65, min: 0.0, max: 1.0, step: 0.05 },
    noiseSpeed: { type: "range", label: "纹理流速", value: overrides.noiseSpeed ?? 1.4, min: 0.0, max: 4.0, step: 0.1 }
  };
}

export default [
  {
    id: "mc_energy_mesh",
    type: "mc_shader",
    name: "能量流光网格",
    tag: "前向3D",
    shaderKind: "mc_energy_mesh",
    blendMode: "dual_body_glow",
    description: "原画保真 3D 弯曲体素挤出 + 实心暗边本体 + 刃口流光与 [0.05..0.5] 泛光标记",
    params: shared3dParams({ meshMode: "auto", scaleBlocks: 3.4, curvature: 0.55, extrudeDepth: 0.18, glowWeight: 0.85, fresnelPower: 2.0, dissolveSharp: 0.65, noiseSpeed: 1.6 })
  },
  {
    id: "mc_ink_gold",
    type: "mc_shader",
    name: "水墨流金双遍",
    tag: "双遍",
    shaderKind: "mc_ink_gold",
    blendMode: "dual_ink_gold",
    description: "预乘浓墨本体（不写泛光）+ 加色逐通道曝光等值金丝与金箔（daozhan_fx 墨刃路线）",
    params: shared3dParams({ meshMode: "auto", scaleBlocks: 3.6, glowWeight: 0.92, fresnelPower: 1.8, dissolveSharp: 0.72, noiseSpeed: 1.25 })
  },
  {
    id: "mc_plasma_volumetric",
    type: "mc_shader",
    name: "体积等离子/黑洞",
    tag: "体积3D",
    shaderKind: "mc_plasma_volumetric",
    blendMode: "additive",
    description: "3D Fresnel 能量壳 + 极坐标旋流核心 + 多普勒倾斜吸积光环",
    params: shared3dParams({ meshMode: "sphere", scaleBlocks: 3.0, glowWeight: 0.9, fresnelPower: 2.8, dissolveSharp: 0.45, noiseSpeed: 1.8 })
  },
  {
    id: "mc_hex_shield",
    type: "mc_shader",
    name: "六边形能量晶壳",
    tag: "护盾3D",
    shaderKind: "mc_hex_shield",
    blendMode: "additive",
    description: "3D 球面正六边形拼板 + 角点亮钉 + 扫光带 + 第一人称视线中心淡出（T-95）",
    params: shared3dParams({ meshMode: "sphere", scaleBlocks: 2.4, elevation: 1.1, glowWeight: 0.82, fresnelPower: 2.5, dissolveSharp: 0.35, noiseSpeed: 1.1 })
  },
  {
    id: "mc_magic_sigil",
    type: "mc_shader",
    name: "逐代法阵刻纹",
    tag: "法阵3D",
    shaderKind: "mc_magic_sigil",
    blendMode: "additive",
    description: "3 代弹性张开环 + 反向符文带 + 六芒星 + 描线火花（shenqi_phoenix_hole 路线）",
    params: shared3dParams({ meshMode: "ground_ring", scaleBlocks: 4.0, elevation: 0.04, glowWeight: 0.86, fresnelPower: 1.5, dissolveSharp: 0.5, noiseSpeed: 1.2 })
  },
  {
    id: "mc_pixel_relief",
    type: "mc_shader",
    name: "像素体素浮雕 3D",
    tag: "浮雕3D",
    shaderKind: "mc_pixel_relief",
    blendMode: "alpha_glow",
    description: "多层深度挤出采样烘焙像素序列帧 + 锐利暗锚边与泛光标记，完整保留自定义/AI 像素主体",
    params: shared3dParams({ meshMode: "relief3d", scaleBlocks: 3.0, elevation: 1.1, glowWeight: 0.85, fresnelPower: 1.8, dissolveSharp: 0.4, noiseSpeed: 1.0 })
  }
];
