/**
 * 炽焰火舌 — Swirling convective flame tongues with dark soot pockets, curling licks, and hot inner core.
 */
import { fbm2 } from "../../core/math.js";
import { standardTimeline } from "../../core/timeline.js";

export default {
  id: "flame_ribbon",
  type: "texture",
  name: "炽焰火舌",
  description: "翻涌对流焰舌与卷曲暗烟涡洞，前沿白热核心，消散时冷却断焰",
  darkRim: true,
  audio: { material: "flame" },
  timeline: (life, revealFrac) => standardTimeline(life, revealFrac, { headPow: 2.2, hold: 0.12, thinOut: 0.42 }),
  // @section sample | 采样对流焰舌密度与热阶（数学上界剪枝跳过冗余噪声）
  sample({ s, v, rel, life, erode, seed }) {
    // Core sits biased toward the leading cutting edge (v ~ 0.68), tongues lick back toward v = 0
    const core = 1 - Math.abs(v - 0.68) * 1.85;
    const baseTail = core - erode * 0.72 - (1 - rel) * 0.18;
    // Exact upper bound: (n - 0.46) * 1.05 <= 0.567, (curl - 0.5) * 0.35 <= 0.175
    if (baseTail + 0.742 < 0.18) return 0;

    // Domain-warped convective turbulence flowing backward along the slash
    const warp = (fbm2(s * 8 - life * 5.2, v * 4.5, seed) - 0.5) * 0.36;
    const n = fbm2(s * 11 - life * 6.5, (v + warp) * 5.0, seed + 11);
    const midHeat = baseTail + (n - 0.46) * 1.05;
    if (midHeat + 0.175 < 0.18) return 0;
    if (midHeat - 0.175 > 0.88 && rel > 0.25) return 6;

    const curl = fbm2(s * 22 - life * 8.0, v * 7.5, seed + 29);
    const heat = midHeat + (curl - 0.5) * 0.35;

    if (heat < 0.18) return 0;
    if (heat > 0.88 && rel > 0.25) return 6;
    if (heat > 0.68) return 5;
    if (heat > 0.50) return 4;
    if (heat > 0.36) return 3;
    if (heat > 0.25) return 2;
    return 1;
  }
};
