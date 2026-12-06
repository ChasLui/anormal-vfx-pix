/**
 * 疾风气旋 — Layered aerodynamic wind-shear streaks with swirling air pockets and razor gale edge.
 */
import { fbm2 } from "../../core/math.js";
import { standardTimeline } from "../../core/timeline.js";

export default {
  id: "wind_vortex",
  type: "texture",
  name: "疾风气旋",
  description: "多层高速流线气刃与负空间涡旋留白，前沿锐利破风、尾部丝状拉散",
  darkRim: true,
  audio: { material: "air" },
  timeline: (life, revealFrac) => standardTimeline(life, revealFrac, { headPow: 2.8, hold: 0.10, thinOut: 0.48 }),
  // @section sample | 采样疾风气旋的流线刻槽、涡洞留白与前沿锋刃
  sample({ s, v, rel, life, erode, seed }) {
    // @section sample:streamlines | 计算沿弧剪切流线与螺旋涡动偏移并提早剪枝无效涡动采样
    const flow = s * 10 - life * 7.2;
    const shear = (fbm2(flow * 0.75, v * 3.8, seed + 5, 3) - 0.5) * 0.34;
    const vv = v + shear;
    const streak = Math.sin((vv * 5.2 + s * 6.5 - life * 4.5) * Math.PI);
    const tailCut = erode * (1.28 - rel * 0.52);
    const baseBody = (1 - Math.abs(v - 0.72) * 1.65) + streak * 0.18 - tailCut;
    // Upper bound on (turb - 0.45) * 0.65 is 0.3575 -> skip turb when body cannot reach 0.14
    if (baseBody < -0.2175) return 0;
    const turb = fbm2(flow * 1.4, vv * 6.0, seed + 23, 3);

    // @section sample:erode_cutoff | 尾部优先丝状啃蚀消散与内缘撕裂
    const body = baseBody + (turb - 0.45) * 0.65;
    if (body < 0.14) return 0;

    // Negative-space wind pocket inside mid-inner band for crisp silhouette depth
    if (v > 0.18 && v < 0.66 && streak < -0.58 && turb < 0.52) return 0;

    // @section sample:level_map | 分配外刃白热风锋、亮流线与内侧暗影收边
    if (v > 0.87 && (rel > 0.35 || body > 0.68) && erode < 0.58) return 6;
    if (body > 0.74 || (v > 0.78 && streak > 0.2)) return 5;
    if (body > 0.54) return 4;
    if (body > 0.36) return 3;
    if (body > 0.22) return 2;
    return 1;
  }
};
