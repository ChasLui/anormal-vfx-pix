/**
 * NetEase Minecraft Post-Process Node Definitions.
 * Mapped directly to the 5-pass MC post-process chain and the live WebGL previewer.
 */

export default [
  {
    id: "mc_bloom",
    type: "mc_postfx",
    name: "真·宽核泛光",
    tag: "5-Pass",
    stage: "bloom",
    description: "1/4 分辨率 2×2 最亮加权提取 + 保色相封顶 + 横纵宽核高斯模糊 + 软肩合成（K-01/K-23/K-47）",
    params: {
      gain: { type: "range", label: "泛光增益", value: 1.5, min: 0.0, max: 6.0, step: 0.1 },
      threshold: { type: "range", label: "提取阈值", value: 0.36, min: 0.02, max: 0.9, step: 0.02 },
      spread: { type: "range", label: "模糊跨度", value: 1.25, min: 0.5, max: 3.0, step: 0.05 },
      tintMix: { type: "range", label: "主题色着色", value: 0.82, min: 0.0, max: 1.0, step: 0.05 },
      softShoulder: { type: "range", label: "软肩限幅", value: 0.72, min: 0.35, max: 0.95, step: 0.05 }
    }
  },
  {
    id: "mc_depth_light",
    type: "mc_postfx",
    name: "深度地形打光",
    tag: "深度光",
    stage: "lighting",
    description: "基于 TEXTURE_2 重建 3D 表面点与法线：台阶/斜坡/墙面受光、草地防黄绿（K-03）、朝天表面焦痕（K-122）",
    params: {
      radiusBlocks: { type: "range", label: "照射半径(格)", value: 6.5, min: 1.0, max: 20.0, step: 0.5 },
      intensity: { type: "range", label: "受光强度", value: 1.0, min: 0.0, max: 2.5, step: 0.05 },
      scorch: { type: "range", label: "地表灼烧残迹", value: 0.45, min: 0.0, max: 1.0, step: 0.05 },
      groundRing: { type: "range", label: "贴地波动法阵", value: 0.35, min: 0.0, max: 1.0, step: 0.05 },
      nearFade: { type: "range", label: "近镜头避让(格)", value: 1.8, min: 0.0, max: 5.0, step: 0.1 }
    }
  },
  {
    id: "mc_depth_outline",
    type: "mc_postfx",
    name: "深度轮廓熔线",
    tag: "视界",
    stage: "outline",
    description: "反深度十字二阶差分描出方块棱边与剪影熔线，高阈值抑制树叶闪烁（K-20/K-123）",
    params: {
      strength: { type: "range", label: "熔线强度", value: 0.8, min: 0.0, max: 2.0, step: 0.05 },
      edgeThreshold: { type: "range", label: "强棱边阈值", value: 0.48, min: 0.08, max: 1.2, step: 0.02 },
      waveSpeed: { type: "range", label: "流光波速", value: 4.0, min: 0.0, max: 10.0, step: 0.2 },
      rangeBlocks: { type: "range", label: "作用范围(格)", value: 18.0, min: 4.0, max: 48.0, step: 1.0 },
      desaturate: { type: "range", label: "底色焦黑化", value: 0.5, min: 0.0, max: 1.0, step: 0.05 }
    }
  },
  {
    id: "mc_env_darken",
    type: "mc_postfx",
    name: "空间前沿压暗",
    tag: "氛围",
    stage: "exposure",
    description: "以施放焦点为中心的空间前沿压暗，保留主题色彩、手持焦点留光区与发光体（DrawExposure 路线）",
    params: {
      darken: { type: "range", label: "压暗深度", value: 0.48, min: 0.0, max: 0.85, step: 0.05 },
      pocketRadius: { type: "range", label: "焦点留光(格)", value: 3.0, min: 0.5, max: 12.0, step: 0.5 },
      affectSky: { type: "range", label: "天空同步压暗", value: 0.75, min: 0.0, max: 1.0, step: 0.05 },
      edgeSoftness: { type: "range", label: "前沿柔化", value: 0.45, min: 0.05, max: 1.0, step: 0.05 }
    }
  },
  {
    id: "mc_space_warp",
    type: "mc_postfx",
    name: "局部3D空间扭曲",
    tag: "扭曲",
    stage: "warp",
    description: "基于 3D 距离的局部热浪抖动 / 冲击波折射 / 对数螺旋吸引，附带深度轮廓防撕裂保护（T-06/K-97）",
    params: {
      warpMode: {
        type: "select",
        label: "扭曲模式",
        value: "heat",
        options: [
          { value: "heat", label: "热浪上升折射" },
          { value: "shock", label: "球面冲击波" },
          { value: "vortex", label: "对数螺旋吸入" }
        ]
      },
      strength: { type: "range", label: "折射强度", value: 0.45, min: 0.0, max: 1.5, step: 0.05 },
      radiusBlocks: { type: "range", label: "作用半径(格)", value: 7.0, min: 1.5, max: 24.0, step: 0.5 },
      chromatic: { type: "range", label: "棱镜色散", value: 0.3, min: 0.0, max: 1.0, step: 0.05 }
    }
  },
  {
    id: "mc_impact_frame",
    type: "mc_postfx",
    name: "峰值冲击帧",
    tag: "高潮",
    stage: "impact",
    description: "仅在遥测峰值帧短暂触发高反差反相与径向漫画速度线，避免高频全屏闪白（T-90）",
    params: {
      strength: { type: "range", label: "冲击强度", value: 0.85, min: 0.0, max: 1.0, step: 0.05 },
      threshold: { type: "range", label: "黑白阈值", value: 0.52, min: 0.1, max: 0.9, step: 0.02 },
      radialLines: { type: "range", label: "放射速度线", value: 0.7, min: 0.0, max: 1.0, step: 0.05 }
    }
  }
];
