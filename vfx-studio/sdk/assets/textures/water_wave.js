/**
 * 沧澜浪涌 — Rolling ocean wave ribbon with curling foam lace, deep undertow, and splash breakup.
 */
import { fbm2 } from "../../core/math.js";
import { standardTimeline } from "../../core/timeline.js";

export default {
  id: "water_wave",
  type: "texture",
  name: "沧澜浪涌",
  description: "翻卷波峰与蕾丝浪沫镂空，暗流底影衬托高光浪脊，消散时化作水珠崩散",
  darkRim: true,
  audio: { material: "air" },
  timeline: (life, revealFrac) => standardTimeline(life, revealFrac, { headPow: 2.3, hold: 0.14, thinOut: 0.44 }),
  // @section sample | 采样浪涌主体、浪花泡沫镂空与暗流边缘
  sample({ s, v, rel, life, erode, seed }) {
    // @section sample:wave_crest | 计算波浪翻卷轮廓并在内缘外提早跳过浪花噪波
    const adv = s * 9.5 - life * 5.6;
    const swell = fbm2(adv * 0.65, v * 4.2, seed + 13, 3);

    // @section sample:erode_splash | 按浪沫密度与侵蚀度执行水花镂空消散
    const innerEdge = 0.10 + (swell - 0.4) * 0.28 + erode * (0.95 - rel * 0.42);
    if (v < innerEdge) return 0;

    const foam = fbm2(adv * 1.9, v * 9.5 + swell * 1.6, seed + 37, 3);
    if (erode > 0.15 && foam < erode * 1.05 - rel * 0.24) return 0;

    // Lacy foam cutouts behind the wave crest
    if (v > 0.42 && v < 0.78 && foam < 0.31 + erode * 0.25) return 0;

    // @section sample:level_map | 按浪脊白沫、通透中水层与暗流底影映射白模阶
    const crestLine = 0.84 + (swell - 0.5) * 0.22;
    const distCrest = v > crestLine ? v - crestLine : crestLine - v;
    if ((distCrest < 0.085 || (v > 0.88 && foam > 0.46)) && erode < 0.62) return 6;
    if (distCrest < 0.16 || foam > 0.68) return 5;
    if (v > 0.56 && swell > 0.42) return 4;
    if (v > 0.34) return 3;
    if (v > innerEdge + 0.08) return 2;
    return 1;
  }
};
