/**
 * 高压电弧 — Dual-spine jagged fractal lightning arc with forked side-bolts & dark plasma rim.
 */
import { fbm2, hash2 } from "../../core/math.js";
import { standardTimeline } from "../../core/timeline.js";

let _alS = NaN, _alTSnap = NaN, _alSeed = NaN;
let _alErodeHash = 0, _alSpine1 = 0, _alSpine2 = 0;

export default {
  id: "arc_lightning",
  type: "texture",
  name: "高压电弧",
  description: "主副双链锯齿闪电脊 + 侧向分叉击穿电火花，消散时分段跳闪熄灭",
  darkRim: true,
  audio: { material: "arc" },
  timeline: (life, revealFrac) => standardTimeline(life, revealFrac, { headPow: 3.4, hold: 0.08, thinOut: 0.25 }),
  // @section sample | 采样双链锯齿高压电弧与分叉微火花（沿弧双脊缓存与条件前置）
  sample({ s, v, rel, life, erode, seed }) {
    // @section sample:snap_erode | 步进时间量化与分段熄灭剔除
    const tSnap = Math.floor(life * 10);
    if (s !== _alS || tSnap !== _alTSnap || seed !== _alSeed) {
      _alS = s; _alTSnap = tSnap; _alSeed = seed;
      _alErodeHash = hash2(Math.floor(s * 14), tSnap, seed + 3);
      const seg = Math.floor(s * 18);
      const f = s * 18 - seg;
      const z0 = hash2(seg, tSnap, seed) * 0.68 + 0.18;
      const z1 = hash2(seg + 1, tSnap, seed) * 0.68 + 0.18;
      _alSpine1 = z0 + (z1 - z0) * f;
      const z2a = hash2(seg, tSnap + 9, seed + 17) * 0.76 + 0.12;
      const z2b = hash2(seg + 1, tSnap + 9, seed + 17) * 0.76 + 0.12;
      _alSpine2 = z2a + (z2b - z2a) * f;
    }
    if (erode > 0.05 && _alErodeHash < erode * 0.85) return 0;

    // @section sample:dual_spine | 计算主副双链锯齿闪电脊距离
    const d1 = Math.abs(v - _alSpine1);
    const d2 = Math.abs(v - _alSpine2);

    if (d1 < 0.065) return 6;
    if (d1 < 0.14 || d2 < 0.055) return 5;
    if (d1 < 0.22 || d2 < 0.11) return 3;

    // @section sample:forks | 仅在脊边有效带内采样分叉击穿微火花
    if (!(d1 < 0.42 || rel > 0.75)) return 0;
    const fork = fbm2(s * 34, v * 10 + tSnap * 1.7, seed + 23);
    if (fork > 0.76) return fork > 0.83 ? 5 : 2;
    return 0;
  }
};
