/**
 * Standard reveal → hold → erosion lifecycle shared by textures.
 * life        : 0..1 across the layer's frame window
 * revealFrac  : life value at which the head reaches the path end (= peak frame)
 */
import { clamp, easeInOutCubic } from "./math.js";

// @section standard_timeline | 计算标准笔触的展开、停顿与蚀刻生命周期参数
export function standardTimeline(life, revealFrac, o = {}) {
  const reveal = clamp(life / Math.max(0.02, revealFrac));
  const head = 1 - Math.pow(1 - reveal, o.headPow ?? 2.4);
  const hold = o.hold ?? 0.12;
  const tailStart = revealFrac + hold * (1 - revealFrac);
  const erode = clamp((life - tailStart) / Math.max(0.05, 1 - tailStart));
  const tail = Math.min(head - 0.002, easeInOutCubic(erode) * (o.tailReach ?? 1));
  const thin = 1 - (o.thinOut ?? 0.55) * erode;
  return { life, reveal, head, tail: Math.max(0, tail), thin, erode };
}
